import { afterEach, describe, expect, it, vi } from "vitest";
import { sslConfig } from "../src/db";

const REMOTE = "postgresql://maple_app:pw@db.example.com:5432/postgres";
const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("database TLS", () => {
  it("verifies the server certificate when a CA is supplied", () => {
    expect(sslConfig({ DATABASE_URL: REMOTE, DATABASE_CA_CERT: PEM, NODE_ENV: "production" }))
      .toEqual({ ca: PEM, rejectUnauthorized: true });
  });

  it("refuses to run unverified in production, so a forgotten CA secret cannot go unnoticed", () => {
    expect(() => sslConfig({ DATABASE_URL: REMOTE, NODE_ENV: "production" }))
      .toThrow(/Refusing to start in production without a database CA/);
    // An empty secret is as good as a missing one.
    expect(() => sslConfig({ DATABASE_URL: REMOTE, DATABASE_CA_CERT: "", PGSSLROOTCERT: "", NODE_ENV: "production" }))
      .toThrow(/DATABASE_CA_CERT/);
  });

  it("still lets development connect unverified, with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(sslConfig({ DATABASE_URL: REMOTE, NODE_ENV: "development" }))
      .toEqual({ rejectUnauthorized: false });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("NOT verifying"));
  });

  it("honours an explicit sslmode=disable for a local database outside production", () => {
    const local = "postgresql://postgres:pw@localhost:5432/maple?sslmode=disable";
    expect(sslConfig({ DATABASE_URL: local, NODE_ENV: "development" })).toBe(false);
  });

  it("refuses sslmode=disable in production, so the connection is never unencrypted there", () => {
    const remote = `${REMOTE}?sslmode=disable`;
    expect(() => sslConfig({ DATABASE_URL: remote, DATABASE_CA_CERT: PEM, NODE_ENV: "production" }))
      .toThrow(/Refusing to start in production with sslmode in DATABASE_URL/);
  });

  it("refuses sslmode=no-verify in production even with a CA, since pg would let it switch verification off", () => {
    expect(() => sslConfig({ DATABASE_URL: `${REMOTE}?sslmode=no-verify`, DATABASE_CA_CERT: PEM, NODE_ENV: "production" }))
      .toThrow(/with sslmode in DATABASE_URL.*Remove sslmode from DATABASE_URL/);
  });

  it("refuses sslrootcert in the production URL, so the CA comes only from DATABASE_CA_CERT or PGSSLROOTCERT", () => {
    expect(() => sslConfig({ DATABASE_URL: `${REMOTE}?sslrootcert=/tmp/ca.pem`, DATABASE_CA_CERT: PEM, NODE_ENV: "production" }))
      .toThrow(/with sslrootcert in DATABASE_URL/);
  });

  it("still verifies a plain production URL that has a CA", () => {
    expect(sslConfig({ DATABASE_URL: `${REMOTE}?application_name=maple`, DATABASE_CA_CERT: PEM, NODE_ENV: "production" }))
      .toEqual({ ca: PEM, rejectUnauthorized: true });
  });

  it("fails the server at startup, not at the first query", async () => {
    // db.ts builds the pool when it is imported, which server.ts does before
    // listening, so a misconfigured machine crashes on boot and fails its
    // health check instead of serving players and erroring later.
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", REMOTE);
    vi.stubEnv("DATABASE_CA_CERT", "");
    vi.stubEnv("PGSSLROOTCERT", "");
    // Outside production db.ts caches its client on globalThis (for dev
    // reloads), and the import at the top of this file already filled it.
    delete (globalThis as { prisma?: unknown }).prisma;
    vi.resetModules();
    await expect(import("../src/db")).rejects.toThrow(/Refusing to start/);
  });
});
