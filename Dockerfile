# One image serving both the API and the built web app, so the browser talks to
# a single origin and needs no CORS or baked-in API URL.

# Pinned by digest, not just the tag. `node:22-slim` alone is whatever Docker Hub
# served on the day of the build, so a redeploy could silently change Node and
# Debian under the app, and a machine left running never saw a security release
# at all. The digest makes every base-image change a visible commit, and
# Dependabot (.github/dependabot.yml) proposes one whenever the tag moves. Keep
# the tag in front of the digest: it is what Dependabot reads to stay on Node 22.
FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
RUN corepack enable
WORKDIR /app

# --- Install dependencies against the lockfile only, so this layer is cached
# until a manifest actually changes. .pnpmfile.cjs takes part in resolution,
# and a frozen install refuses to run if it is missing.
FROM base AS deps
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json .pnpmfile.cjs ./
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/
COPY packages/types/package.json ./packages/types/
RUN pnpm install --frozen-lockfile

# --- Build the web bundle and generate the Prisma client.
FROM deps AS build
COPY . .
RUN pnpm --filter api exec prisma generate \
 && pnpm --filter web build

# --- Runtime. The API runs from source under tsx, which is what dev uses too,
# so there is no separate build output to keep in step.
#
# Dependencies are installed fresh with --prod rather than copied from the build
# stage: that stage carries the web toolchain, TypeScript and the Prisma CLI,
# which together are most of the image and none of which run in production.
# (--prod alone is not enough for the Prisma CLI; see .pnpmfile.cjs.)
FROM base AS runtime
ENV NODE_ENV=production
ENV PORT=8080
# Serve the web bundle from the same process as the API.
ENV WEB_ROOT=/app/apps/web/dist

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json .pnpmfile.cjs ./
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/
COPY packages/types/package.json ./packages/types/
RUN pnpm install --prod --frozen-lockfile --filter api...  && pnpm store prune

# Only what the server runs: its source (with the Prisma client generated into
# src/generated) and the tsconfig tsx reads. Copying all of apps/api would also
# bring the build stage's apps/api/node_modules, whose links point at the full
# install (Prisma CLI, Vitest, TypeScript) and would replace the --prod ones
# above, along with the seed, its city data and the admin scripts.
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/api/src ./apps/api/src
COPY --from=build /app/apps/api/tsconfig.json ./apps/api/
COPY --from=build /app/apps/web/dist ./apps/web/dist

WORKDIR /app/apps/api
EXPOSE 8080

# Run as the unprivileged user the Node image ships, not root. The server only
# reads its files and listens on 8080, so it needs no more; a code-execution
# bug then lands as `node`, which cannot modify the app or the system. The
# files above stay owned by root on purpose, so the process cannot rewrite them.
USER node

# Migrations are NOT run here. They need admin rights the runtime role does not
# have, and every booting machine would race to apply them. Run
# `pnpm --filter api migrate:deploy` before deploying instead.
#
# tsx is started directly rather than through npx: npx adds an npm process
# between the platform and the server, and checks the npm registry for updates
# on every boot.
CMD ["node_modules/.bin/tsx", "src/server.ts"]
