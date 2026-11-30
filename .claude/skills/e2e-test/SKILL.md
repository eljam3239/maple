---
name: e2e-test
description: Run Maple end to end against a throwaway local Postgres - start the database, migrate, seed, run the API and web app, play games over HTTP or in a browser, and tear it all down. Use when reproducing a bug, verifying a fix or feature in the real app, checking UI changes visually, or testing schema, SQL, grant, or proxy changes that unit tests (which mock Prisma and fetch) cannot catch.
---

# End-to-end testing Maple

Unit tests mock Prisma and fetch, so they cannot catch schema drift, SQL mistakes, grant problems, proxy issues, or anything visual.
For bug fixes, reproduce the bug end to end first.
For UI changes, look at the result in a real browser.

## Safety first

**Never run E2E against the database in `apps/api/.env`.**
It points at Supabase, `pnpm seed` is destructive, and `.env` also sets `ADMIN_DATABASE_URL`, which takes precedence over `DATABASE_URL` for migrations and the seed.
`dotenv` does not override variables already in the environment, so export *both* URLs (and blank the CA path) to point everything at a throwaway local Postgres.
Every command below that touches the database must run in a shell with these exports.

## Setup

```bash
# 1. Throwaway database (port 5433 to avoid clashing with a local Postgres)
docker run -d --rm --name maple-e2e-pg -e POSTGRES_PASSWORD=maple -e POSTGRES_DB=maple -p 5433:5432 postgres:16
until docker exec maple-e2e-pg pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done

# 2. Point every tool at it, in this shell only
export DATABASE_URL="postgresql://postgres:maple@localhost:5433/maple?sslmode=disable"
export ADMIN_DATABASE_URL="$DATABASE_URL"
export PGSSLROOTCERT=

# 3. Schema and data
pnpm --filter api generate
pnpm --filter api exec prisma migrate deploy
pnpm --filter api seed                     # "Cities seeded: 2750 guessable, 174 answerable"

# 4. Run it (API :3000, web :5173 proxying /api to the API)
pnpm dev                                   # open http://localhost:5173
```

Run `pnpm dev` in the background when driving it from an agent session, and wait for `curl -sf localhost:3000/api/health` to succeed before testing.

## Driving the API directly

```bash
P=$(curl -s -XPOST localhost:3000/api/player | jq -r .playerId)
SID=$(curl -s -XPOST localhost:3000/api/session -H 'content-type: application/json' -d "{\"playerId\":\"$P\"}" | jq -r .sessionId)
curl -s -XPOST localhost:3000/api/guess -H 'content-type: application/json' -d "{\"sessionId\":\"$SID\",\"city\":\"Montreal\"}"

# Peek at today's answer (local DB only) to test the winning path
docker exec maple-e2e-pg psql -U postgres -d maple -tc \
  'select c.id, c.name from "DailyPuzzle" d join "City" c on c.id = d."cityId" order by d.date desc limit 1'
```

## What to check

- Before game over, neither `/api/guess` nor `/api/session` contains `answer` or anything that pins down the target.
- Win path: guess the target's id, and check that `gameOver`, `won`, `answer`, and `stats` are present and the session is completed.
- Loss path: 13 wrong guesses, then a 14th returns `SESSION_COMPLETED`.
- Reload mid-game and after game over, and check that guesses, map pins, and the result restore correctly.
- Unknown city gives `CITY_NOT_FOUND`, and the UI shows the translated message rather than server text.
- Both languages: switch with the picker and check that nothing overflows or stays untranslated.

Gotchas:

- "Today" is the **UTC** date, so in Canadian evenings the puzzle date is already tomorrow.
- `/api/player` allows only 5 calls an hour per IP, so reuse a player id instead of minting new ones in loops.

## In the browser

Use the `claude-in-chrome` skill (or any real browser) against `http://localhost:5173`.
Play a full game, check the map, guess table, autocomplete, win modal, share text, and How-To, at desktop and phone widths, in English and French.
To start a fresh game as a new player, clear `maple-playerId` from localStorage.
To replay as the same player, delete their rows in the local database (`Guess`, then `GameSession`).
Be picky about visual details: misalignment, overflow, wrong colours, and layout jumps are bugs worth fixing.

## Production-like single origin

```bash
pnpm --filter web build
cd apps/api && PORT=8080 WEB_ROOT=../web/dist npx tsx src/server.ts
# http://localhost:8080 serves the SPA; /some/route falls back to index.html; /api/nope is a JSON 404
```

## Least-privilege role

To test against the role production uses, run `pnpm --filter api create-app-role` with the local URLs exported.
It **rewrites `apps/api/.env`**, so back the file up first and restore it afterwards.
A new query that needs a grant `maple_app` lacks will only fail here, not in unit tests.

## Teardown

Always clean up when done:

```bash
for p in 3000 5173 8080; do lsof -tiTCP:$p -sTCP:LISTEN | xargs -r kill; done
docker stop maple-e2e-pg     # --rm deletes it
```

Confirm `git status` is clean apart from your intended changes (in particular, `apps/api/.env` must be untouched).
