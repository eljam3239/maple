# Maple - agent guide

Maple is a daily Canadian city guessing game, live at maple-daily on Fly.io.
Every player gets the same target city each UTC day and has 13 guesses (`MAX_GUESSES` in `packages/types`).
After each guess the player learns the distance, compass direction, how many province borders separate the guess from the target's province, and whether the target is bigger or smaller.
The UI is available in English and French.

The single most important invariant: **the answer never reaches the browser until the game is over.**
The client posts guesses, the API looks up the target server-side and returns only derived hints, and the target is revealed only once the session is solved or out of guesses.
Any change that touches `/api/session`, `/api/guess`, or what the web app fetches must preserve this.

`README.md` is the human-facing doc (setup, env vars, deployment).
This file is about how the code works and how to change it safely.

## Repo layout

pnpm workspace (`pnpm-workspace.yaml`), Node 22+, pnpm 10.

```
apps/
  api/                    Fastify 5 + Prisma 7 + PostgreSQL
    src/
      server.ts           Entry point: loads .env, builds the app, listens
      app.ts              buildApp(): routes, rate limiting, error handling, static SPA serving
      db.ts               The one shared PrismaClient (TLS config, pool size)
      errors.ts           GameError and its codes - the only errors whose message reaches a client
      services/
        puzzle.ts         getOrCreateDailyPuzzle() - picks today's target
        session.ts        createPlayer(), getOrCreateSession() - restores in-progress games
        guess.ts          evaluateGuess() - the core game turn
        stats.ts          computeStats() - streaks, win %, average guesses
        cities.ts         listCities() - the guessable pool for autocomplete
      utils/
        geo.ts            Haversine distance, 8-point compass direction
        provinces.ts      Province adjacency graph + BFS "province distance"
      generated/prisma/   Generated Prisma client (gitignored, `pnpm --filter api generate`)
    prisma/
      schema.prisma       Data model
      migrations/         SQL migrations (applied with the admin role, never by the app)
      seed.ts             Destructive city reload
      build-cities.ts     Regenerates data/canadian_cities_full.json from GeoNames
      data/               Committed city JSON; geonames/ cache is gitignored
    scripts/
      create-app-role.ts  Creates the least-privilege `maple_app` role and rewrites .env
      db-doctor.ts        Deploy-readiness checks for a database
    test/                 Vitest, Prisma mocked, routes driven via app.inject()
  web/                    React 19 + Vite SPA
    src/
      App.tsx             Game loop, map, guess table, session init (the bulk of the UI)
      CityAutocomplete.tsx  Guess input with keyboard-navigable suggestions
      WinModal.tsx        End-of-game stats, share button, Native Land link
      HowTo.tsx, LanguagePicker.tsx, GitHubLink.tsx, MapleLeaf.tsx
      search.ts           Accent/case-insensitive city matching and ranking
      share.ts            Emoji share grid, clipboard, Native Land deep link
      puzzle.ts           "Maple #N" puzzle numbering from LAUNCH_EPOCH
      i18n/               translations.tsx (Dict type, en + fr), LanguageContext.tsx (useLang)
    public/               canada-provinces.geojson, icons
    test/                 Vitest + React Testing Library in jsdom, fetch mocked
packages/
  types/index.ts          Shared API contract: MAX_GUESSES, GuessResponse, CityRef, PlayerStats
Dockerfile, fly.toml      One image serving API + built web app; Fly region yyz
.github/workflows/ci.yml  generate -> typecheck -> lint -> test -> web build
```

## Terminology

- **City** - a row in `City`, built from GeoNames.
  Identified by `id`, and unique by `(name, province)`, because names repeat across provinces (Windsor ON vs Windsor NS).
- **Guessable** - `City.guessable`.
  About 2,750 places with 1,000+ residents.
  The whole list ships to the client for instant autocomplete, so this list is not secret.
- **Answerable** - `City.answerable`.
  The curated, regionally balanced subset (~174) that can be a daily target.
  Selection knobs and manual overrides live at the top of `apps/api/prisma/build-cities.ts`.
- **Aliases** - alternate spellings, mostly accent-free (`Montreal` for `Montréal`).
  Both the client search and the server name lookup match on them.
- **Daily puzzle** - `DailyPuzzle`, one row per UTC date (the primary key), pointing at the target city.
  Created lazily by the first request of the day.
- **Player** - an anonymous identity.
  The id lives in the browser's `localStorage` under `maple-playerId`, and there are no accounts.
- **Session** - `GameSession`, one per `(player, puzzleDate)`.
  It snapshots `targetCityId` and becomes `completed` on a win or on the 13th guess.
- **Guess** - one turn, stored with its computed `distanceKm`, `direction`, and `correct`.
- **Province distance** - the number of province/territory borders between the guessed city's province and the target's, from BFS over the adjacency graph in `utils/provinces.ts`.
  0 means same province, and 99 means unreachable or unknown.
  It drives the map's province colouring.
- **Population hint** - `larger` / `smaller` / `equal`, describing the *target* relative to the guess ("the answer is larger").
- **Maple #N** - the share-text puzzle number, counted in days since `LAUNCH_EPOCH` (2026-01-01) in `apps/web/src/puzzle.ts`.
- **Admin role vs app role** - `ADMIN_DATABASE_URL` owns the schema and is used by migrations, the seed, and scripts.
  `DATABASE_URL` in production is `maple_app`, which can only SELECT and INSERT (plus UPDATE on `GameSession`), and has no DELETE anywhere.
- **Doctor** - `pnpm --filter api doctor`, a database deploy-readiness report.

## How the important pieces work

### A round of play

1. The web app loads `/canada-provinces.geojson` and `GET /api/cities` (the guessable pool, ordered by population).
2. `getOrCreatePlayerId()` in `App.tsx` reads `maple-playerId` from localStorage, or calls `POST /api/player` (rate-limited to 5/hour/IP because each call writes a row).
3. `POST /api/session {playerId}` calls `getOrCreateSession`.
   That creates the player row if the id is unknown, ensures today's puzzle exists, and either creates a session or restores the existing one with its guesses re-derived against the target.
   A completed session also returns `answer`, so a reload after finishing shows the result without popping the modal again.
4. `POST /api/guess {sessionId, cityId}` (or `city` by name as a fallback) calls `evaluateGuess`.
   It rejects completed sessions and over-limit guesses, resolves the city (by id, or case-insensitively by name or alias via raw SQL, with the most populous winning), computes the hints, stores the guess, and on game over marks the session completed and attaches `answer` and `stats`.

### Daily puzzle selection

`getOrCreateDailyPuzzle()` keys on UTC midnight and picks a uniformly random answerable city.
At UTC midnight many players race to insert the same primary key.
The loser catches Prisma `P2002` and reads back the winner's row, so everyone gets the same city and nobody gets an error.
There is no pre-scheduled puzzle list and no no-repeat logic.

### Errors

Routes wrap their handler in `try { ... } catch (err) { return fail(res, err) }`.
A `GameError` becomes a 400 with `{code, error}`.
Anything else is logged and becomes a generic 500 `{code: "INTERNAL"}`, so Prisma or connection messages never leak.
The web app translates `code` through `apiErrorMessage()` in `App.tsx` and never shows server text.
A new player-facing failure needs a new `GameErrorCode`, a translation key in both languages, and a case in `apiErrorMessage`.

### Serving and deployment

In dev, Vite on `:5173` proxies `/api/*` to the API on `:3000`.
In production, one process serves both: `buildApp()` registers `@fastify/static` when `WEB_ROOT` exists, and unmatched GETs fall back to `index.html`, except under `/api/`, which stays a JSON 404.
`/api/health` always returns 200 and touches the database at most every 5 minutes, which keeps the Supabase free-tier project from pausing.
Migrations are run by hand with the admin credential before `fly deploy`, never in the container.

### Database security

The connection is TLS by default.
It is verified when `PGSSLROOTCERT` or `DATABASE_CA_CERT` is set, and `?sslmode=disable` is for local databases only.
The `restrict_supabase_data_api` migration revokes Supabase's `anon`/`authenticated` grants and enables RLS.
It is guarded so it also applies to plain Postgres.

### City data

`build-cities.ts` → `prisma/data/canadian_cities_full.json` (committed) → `seed.ts` → `City` table.
Province name strings must match exactly across `build-cities.ts` (`ADMIN1`), `utils/provinces.ts` (`ADJACENCY`), the web app's province abbreviations, and the `name` property in `public/canada-provinces.geojson`.

### Web app

`App.tsx` owns all game state (guesses, game over, answer, stats) and the map, built with `react-simple-maps` and d3-geo, with pins, province colouring by province distance, and click/scroll zoom.
`search.ts` does the matching: it strips diacritics and lowercases, ranks whole-name prefix above word prefix above substring, and keeps population order within a tier.
All user-facing strings come from `useLang().t`.

## Commands

```bash
pnpm install
pnpm --filter api generate     # required before typecheck/test/run; CI does this too
pnpm dev                       # API :3000 + web :5173
pnpm test                      # both workspaces, no database needed
pnpm check                     # typecheck + lint + test, what CI runs (CI also builds web)
pnpm --filter web build        # catches anything that typechecks but won't bundle
```

Run `pnpm check` and `pnpm --filter web build` before calling a change done.

## End-to-end testing

Unit tests mock Prisma and fetch, so they cannot catch schema drift, SQL mistakes, grant problems, proxy issues, or anything visual.
For bug fixes, reproduce the bug end to end first.
For UI changes, look at the result in a real browser.

**Never run E2E against the database in `apps/api/.env`.**
It points at Supabase, `pnpm seed` is destructive, and `.env` also sets `ADMIN_DATABASE_URL`, which takes precedence over `DATABASE_URL` for migrations and the seed.
`dotenv` does not override variables already in the environment, so export *both* URLs (and blank the CA path) to point everything at a throwaway local Postgres:

```bash
# 1. Throwaway database (port 5433 to avoid clashing with a local Postgres)
docker run -d --rm --name maple-e2e-pg -e POSTGRES_PASSWORD=maple -e POSTGRES_DB=maple -p 5433:5432 postgres:16

# 2. Point every tool at it, in this shell only
export DATABASE_URL="postgresql://postgres:maple@localhost:5433/maple?sslmode=disable"
export ADMIN_DATABASE_URL="$DATABASE_URL"
export PGSSLROOTCERT=

# 3. Schema and data
pnpm --filter api generate
pnpm --filter api exec prisma migrate deploy
pnpm --filter api seed                     # "Cities seeded: 2750 guessable, 174 answerable"

# 4. Run it
pnpm dev                                   # open http://localhost:5173
```

### Driving the API directly

```bash
P=$(curl -s -XPOST localhost:3000/api/player | jq -r .playerId)
SID=$(curl -s -XPOST localhost:3000/api/session -H 'content-type: application/json' -d "{\"playerId\":\"$P\"}" | jq -r .sessionId)
curl -s -XPOST localhost:3000/api/guess -H 'content-type: application/json' -d "{\"sessionId\":\"$SID\",\"city\":\"Montreal\"}"

# Peek at today's answer (local DB only) to test the winning path
docker exec maple-e2e-pg psql -U postgres -d maple -tc \
  'select c.id, c.name from "DailyPuzzle" d join "City" c on c.id = d."cityId" order by d.date desc limit 1'
```

Things worth checking end to end:

- Before game over, neither `/api/guess` nor `/api/session` contains `answer` or anything that pins down the target.
- Win path: guess the target's id, and check that `gameOver`, `won`, `answer`, and `stats` are present and the session is completed.
- Loss path: 13 wrong guesses, then a 14th returns `SESSION_COMPLETED`.
- Reload mid-game and after game over, and check that guesses, map pins, and the result restore correctly.
- Unknown city gives `CITY_NOT_FOUND`, and the UI shows the translated message rather than server text.
- Both languages: switch with the picker and check that nothing overflows or stays untranslated.
- "Today" is the **UTC** date, so in Canadian evenings the puzzle date is already tomorrow.
  `/api/player` allows only 5 calls an hour per IP, so reuse a player id instead of minting new ones in loops.

### In the browser

Use the `claude-in-chrome` skill (or any real browser) against `http://localhost:5173`.
Play a full game, check the map, guess table, autocomplete, win modal, share text, and How-To, at desktop and phone widths, in English and French.
To start a fresh game as a new player, clear `maple-playerId` from localStorage.
To replay as the same player, delete their rows in the local database (`Guess`, then `GameSession`).
Be picky about visual details: misalignment, overflow, wrong colours, and layout jumps are bugs worth fixing.

### Production-like single origin

```bash
pnpm --filter web build
cd apps/api && PORT=8080 WEB_ROOT=../web/dist npx tsx src/server.ts
# http://localhost:8080 serves the SPA; /some/route falls back to index.html; /api/nope is a JSON 404
```

### Least-privilege role

To test against the role production uses, run `pnpm --filter api create-app-role` with the local URLs exported.
Note that it **rewrites `apps/api/.env`**, so back the file up first and restore it afterwards.
A new query that needs a grant `maple_app` lacks will only fail here, not in unit tests.

### Teardown

```bash
docker stop maple-e2e-pg     # --rm deletes it
```

## Conventions

### Code style

- TypeScript everywhere, strict.
  The API uses double quotes and semicolons, and the web app uses single quotes and no semicolons.
  Match the file you are in.
- Comments explain *why*: the constraint, the incident, the trade-off.
  Long explanatory comments are normal here (see `app.ts`, `db.ts`, `puzzle.ts`).
  Keep that standard when adding non-obvious code, and keep existing comments accurate when changing behaviour.
- Never use the em dash character.
  Use a plain `-`.
- The API runs from source under `tsx` in dev and production, so there is no build step to keep in sync.

### API

- Business logic lives in `services/`, and route handlers only validate input and call a service.
- Import Prisma only from `src/db.ts`.
  Never construct another `PrismaClient` in app code; only seed and scripts do, because they need the admin URL.
- Throw `GameError` for anything a player can cause.
  Plain `Error` means a bug and becomes a generic 500.
- Anything that reveals the target must be gated on game over.
- Schema changes:
  - Add a migration with `prisma migrate dev` against a *local* database.
  - Guard Supabase-specific SQL with role-existence checks.
  - Add a grant for any new table or operation to `GRANTS` in `scripts/create-app-role.ts` (no DELETE unless truly required).
  - Teach `db-doctor.ts` about it if relevant.
- Shared contract types and constants go in `packages/types` and are imported as `@maple/types`.
  `PlayerStats` is currently also duplicated in `api/src/services/stats.ts` and `web/src/share.ts`, so keep those in step or consolidate.

### Web

- Every user-facing string goes through `useLang().t`.
  Add the key to the `Dict` interface and to **both** `en` and `fr`, and `translations.test.ts` fails if French is incomplete.
  Strings that need a count, a name, or markup are functions.
- Translate API error `code`s and never render server messages.
- Guard `localStorage` access with try/catch, since privacy browsers throw.
- ESLint (`pnpm lint`) covers the web workspace only.
  Avoid suppressions, and when one is unavoidable, explain it inline like the existing ones.

### Tests

- Tests live in each workspace's `test/` directory, not next to the source.
- API tests mock `../src/db` with `vi.hoisted` + `vi.mock` and drive the real Fastify app via `buildApp({ logger: false })` and `app.inject()`.
  `vitest.config.ts` points `DATABASE_URL` at a dead port so an unmocked query fails loudly.
- Web tests use React Testing Library with a mocked `fetch`, and mock `react-simple-maps`.
  Vitest globals are off, so import `describe`/`it`/`expect` explicitly.
- Name tests after the behaviour they protect ("stays 200 when the database is down, so the host does not restart-loop").
- New behaviour gets a test, and the invariants listed in the README's Tests section must stay covered.
  Fix flaky tests rather than retrying them.

### Data and secrets

- Never commit `.env*` files or CA certificates.
- Never run `pnpm seed`, `SEED_FORCE=1`, or `create-app-role` against a database you did not create for the purpose.
- Never put `ADMIN_DATABASE_URL` in production secrets.
- Don't hand-edit `canadian_cities_full.json`.
  Change the knobs or overrides in `build-cities.ts` and regenerate.
- Don't edit `src/generated/` or `pnpm-lock.yaml` by hand.

### Git

- Commit messages are short, imperative, and sentence-case, describing the outcome ("Keep the database awake from the health check", "Run the API as a least-privilege database role").
- No AI co-author or attribution trailers.
- CI must pass on `main` and on PRs.
