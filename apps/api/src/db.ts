import fs from "node:fs";
import { PrismaClient } from "./generated/prisma";
import { PrismaPg } from "@prisma/adapter-pg";

/**
 * TLS settings for the database connection.
 *
 * node-postgres defaults SSL *off*, so without this the password and every
 * query cross the public internet in the clear. Supabase presents a cert from
 * its own CA ("Supabase Intermediate 2021 CA"), which Node doesn't trust out of
 * the box — so `sslmode=require` in the URL fails outright with "self-signed
 * certificate in certificate chain".
 *
 * Supply the CA and the connection is encrypted *and* verified. Download it
 * from the Supabase dashboard (Project Settings -> Database -> SSL
 * Configuration) and point PGSSLROOTCERT at the file, or paste the PEM into
 * DATABASE_CA_CERT for hosts that only take environment variables.
 *
 * Without a CA we can still negotiate TLS, but cannot verify who we are
 * talking to: that stops passive snooping, not an active man-in-the-middle,
 * who would see the password and every query. In development that is a
 * convenience, so it warns. In production it refuses to start: the CA lives in
 * a host secret that is easy to forget, and a missing one used to mean nothing
 * more than a log line nobody reads, while the app quietly accepted any
 * certificate.
 *
 * `?sslmode=disable` in DATABASE_URL turns TLS off entirely, for local
 * databases that do not offer it. Production refuses it, and every other TLS
 * parameter in DATABASE_URL (`ssl`, `sslmode`, `sslrootcert`, `sslcert`,
 * `sslkey`, `sslnegotiation`, `uselibpqcompat`): node-postgres applies them
 * over the config built here, so `sslmode=no-verify`, the usual workaround for
 * Supabase's certificate error, would quietly turn verification back off.
 * There, TLS is configured only by DATABASE_CA_CERT or PGSSLROOTCERT.
 */
export function sslConfig(env: NodeJS.ProcessEnv = process.env) {
  // Explicit opt-out for databases that don't speak TLS at all - a local
  // Postgres in Docker, say. Without this the pool refuses to connect to them
  // with "The server does not support SSL connections".
  const params = env.DATABASE_URL ? new URL(env.DATABASE_URL).searchParams : new URLSearchParams();
  if (env.NODE_ENV === "production") {
    for (const name of params.keys()) {
      if (name.startsWith("ssl") || name === "uselibpqcompat") {
        throw new Error(
          `[db] Refusing to start in production with ${name} in DATABASE_URL: ` +
            "the database connection must use verified TLS, which is configured " +
            `by DATABASE_CA_CERT or PGSSLROOTCERT. Remove ${name} from DATABASE_URL.`,
        );
      }
    }
  }
  if (params.get("sslmode") === "disable") return false;

  const inline = env.DATABASE_CA_CERT;
  const certPath = env.PGSSLROOTCERT;
  const ca = inline || (certPath ? fs.readFileSync(certPath, "utf8") : undefined);

  if (ca) return { ca, rejectUnauthorized: true };

  if (env.NODE_ENV === "production") {
    throw new Error(
      "[db] Refusing to start in production without a database CA: set " +
        "DATABASE_CA_CERT (the PEM itself) or PGSSLROOTCERT (a path to it), so " +
        "the server certificate is verified.",
    );
  }

  console.warn(
    "[db] No DATABASE_CA_CERT or PGSSLROOTCERT set: connecting over TLS but " +
      "NOT verifying the server certificate. Production refuses to start like this.",
  );
  return { rejectUnauthorized: false };
}

/**
 * The one Prisma client for the process.
 *
 * Each service used to construct its own, which meant six independent
 * connection pools against the same database — six times the connections, and
 * a fast route to exhausting a hosted Postgres plan's limit.
 *
 * `max` is set explicitly because the default is easy to overrun: the Supabase
 * session-mode pooler holds one server connection per client connection, and
 * the database allows 60 in total. Budget it across however many instances of
 * this process you run.
 */
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL,
      ssl: sslConfig(),
      max: Number(process.env.DATABASE_POOL_MAX ?? 10),
    }),
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
