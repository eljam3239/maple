// Keeps the Prisma CLI out of the production install.
//
// @prisma/client declares `prisma` and `typescript` as optional peers. Because
// apps/api lists both as devDependencies, pnpm binds them to @prisma/client
// in the lockfile, and from then on they count as dependencies of a production
// package: `pnpm install --prod` installs them anyway. In the runtime image
// that dragged in the Prisma CLI, Studio, pglite, Effect, Hono, mysql2, React
// and TypeScript, none of which the server runs, and most of the image's
// dependency advisories came with them.
//
// The server never needs either peer: it imports the client generated into
// src/generated at build time, and the CLI is only used by developers and the
// build stage, which still get it through apps/api's devDependencies.
function readPackage(pkg) {
  if (pkg.name === "@prisma/client") {
    for (const peer of ["prisma", "typescript"]) {
      delete pkg.peerDependencies?.[peer];
      delete pkg.peerDependenciesMeta?.[peer];
    }
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
