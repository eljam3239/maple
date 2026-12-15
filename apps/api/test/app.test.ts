import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { GameError } from "../src/errors";

// The city list's cache is exercised for real, so its queries are mocked at
// the Prisma level rather than by stubbing the service.
const { prisma } = vi.hoisted(() => ({
  prisma: { $queryRaw: vi.fn(), city: { findMany: vi.fn(), aggregate: vi.fn() } },
}));
vi.mock("../src/db", () => ({ prisma }));

const { createPlayer, getOrCreateSession, evaluateGuess } = vi.hoisted(() => ({
  createPlayer: vi.fn(),
  getOrCreateSession: vi.fn(),
  evaluateGuess: vi.fn(),
}));
vi.mock("../src/services/session", () => ({ createPlayer, getOrCreateSession }));
vi.mock("../src/services/guess", () => ({ evaluateGuess }));

const { buildApp } = await import("../src/app");

// Ids shaped like the ones the API hands out (Prisma cuid()).
const PLAYER = "cmxjnpche001zt6ulaca6pty9";
const SESSION = "cmxjnpchf0020t6ul1a2b3c4d";

let app: FastifyInstance;

// Enough rows to cross the compression threshold, like the real ~2,750.
const CITIES = Array.from({ length: 200 }, (_, i) => ({
  id: i + 1,
  name: `City ${i + 1}`,
  province: "Ontario",
  aliases: [],
}));

/** What prisma.city.aggregate resolves to for the guessable-pool fingerprint. */
function fingerprint(count: number, maxId: number) {
  return { _count: { _all: count }, _max: { id: maxId } };
}

beforeEach(async () => {
  vi.clearAllMocks();
  prisma.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
  prisma.city.findMany.mockResolvedValue(CITIES);
  prisma.city.aggregate.mockResolvedValue(fingerprint(CITIES.length, 2750));
  createPlayer.mockResolvedValue({ playerId: PLAYER });
  getOrCreateSession.mockResolvedValue({ sessionId: SESSION, guesses: [] });
  evaluateGuess.mockResolvedValue({ correct: false });
  app = await buildApp({ logger: false });
});

afterEach(async () => {
  await app.close();
});

describe("GET /api/health", () => {
  it("reports the API up and the database reachable", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "maple-map API running", db: "ok" });
  });

  it("stays 200 when the database is down, so the host does not restart-loop", async () => {
    prisma.$queryRaw.mockRejectedValue(new Error("ECONNREFUSED"));
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json().db).toBe("unreachable");
  });

  it("throttles the keep-alive query rather than running it every probe", async () => {
    // Fly probes every 30s; the database should be touched every 5 minutes.
    for (let i = 0; i < 5; i++) await app.inject({ method: "GET", url: "/api/health" });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("re-checks once the throttle window has passed", async () => {
    vi.useFakeTimers();
    try {
      await app.inject({ method: "GET", url: "/api/health" });
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      await app.inject({ method: "GET", url: "/api/health" });
    } finally {
      vi.useRealTimers();
    }
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });
});

describe("GET /api/cities", () => {
  const get = (headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url: "/api/cities", headers });

  it("serves the guessable list", async () => {
    prisma.city.findMany.mockResolvedValue([{ id: 1, name: "Toronto", province: "Ontario", aliases: [] }]);
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.json()).toEqual([{ id: 1, name: "Toronto", province: "Ontario", aliases: [] }]);
  });

  it("reads the list from the database once, not on every page load", async () => {
    // Querying it per load moved ~140 KB out of Supabase each time, enough to
    // exhaust the Free Plan's egress quota with ordinary traffic.
    for (let i = 0; i < 5; i++) expect((await get()).statusCode).toBe(200);
    expect(prisma.city.findMany).toHaveBeenCalledTimes(1);
  });

  it("lets the browser revalidate with a strong ETag instead of downloading it again", async () => {
    const first = await get();
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(first.headers["cache-control"]).toBe("public, no-cache");

    const again = await get({ "if-none-match": etag });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe("");
    expect(again.headers.etag).toBe(etag);

    // Weak comparison applies, and any listed tag may match.
    expect((await get({ "if-none-match": `"other", W/${etag}` })).statusCode).toBe(304);
    expect((await get({ "if-none-match": '"other"' })).statusCode).toBe(200);
  });

  it("compresses the list for browsers that accept it", async () => {
    const plain = await get();

    const br = await get({ "accept-encoding": "br, gzip" });
    expect(br.headers["content-encoding"]).toBe("br");
    expect(br.headers.vary).toContain("accept-encoding");
    expect(br.rawPayload.length).toBeLessThan(plain.rawPayload.length / 3);
    expect(zlib.brotliDecompressSync(br.rawPayload).toString()).toBe(plain.body);

    const gzip = await get({ "accept-encoding": "gzip" });
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(zlib.gunzipSync(gzip.rawPayload).toString()).toBe(plain.body);

    expect(plain.headers["content-encoding"]).toBeUndefined();
  });

  it("picks up a reseed after the revalidation interval, with a new ETag", async () => {
    // A reseed reassigns every city id; a list kept forever would make players
    // submit ids that now point at different cities.
    vi.useFakeTimers();
    try {
      const before = await get();
      prisma.city.findMany.mockResolvedValue([{ id: 2751, name: "Toronto", province: "Ontario", aliases: [] }]);
      prisma.city.aggregate.mockResolvedValue(fingerprint(1, 2751));

      expect((await get()).headers.etag).toBe(before.headers.etag);
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      const after = await get({ "if-none-match": before.headers.etag as string });

      expect(after.statusCode).toBe(200);
      expect(after.headers.etag).not.toBe(before.headers.etag);
      expect(after.json()[0].id).toBe(2751);
    } finally {
      vi.useRealTimers();
    }
  });

  it("only checks a fingerprint when the list has not changed", async () => {
    vi.useFakeTimers();
    try {
      await get();
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      expect((await get()).statusCode).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    expect(prisma.city.aggregate).toHaveBeenCalledTimes(2);
    expect(prisma.city.findMany).toHaveBeenCalledTimes(1);
  });

  it("returns a generic 500 when revalidation fails, then recovers on the next request", async () => {
    vi.useFakeTimers();
    try {
      const before = await get();
      prisma.city.aggregate.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);

      const during = await get();
      expect(during.statusCode).toBe(500);
      expect(during.json()).toEqual({ code: "INTERNAL", error: expect.any(String) });
      expect(during.body).not.toContain("ECONNREFUSED");

      const after = await get();
      expect(after.statusCode).toBe(200);
      expect(after.body).toBe(before.body);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("POST /api/player", () => {
  it("mints a player from the web app's bodiless POST", async () => {
    const res = await app.inject({ method: "POST", url: "/api/player" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ playerId: PLAYER });
  });

  it("takes no fields, so a client cannot choose its own id", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/player", payload: { id: "chosenbytheclient0000001" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("INVALID_REQUEST");
    expect(createPlayer).not.toHaveBeenCalled();
  });
});

describe("POST /api/session", () => {
  it("rejects a request with no playerId", async () => {
    const res = await app.inject({ method: "POST", url: "/api/session", payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("MISSING_FIELDS");
    expect(getOrCreateSession).not.toHaveBeenCalled();
  });

  it("passes the playerId through to the service", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/session", payload: { playerId: PLAYER },
    });
    expect(res.statusCode).toBe(200);
    expect(getOrCreateSession).toHaveBeenCalledWith(PLAYER);
  });

  it.each([
    ["the string the web app once stored", "undefined"],
    ["an arbitrary label", "audit-1234"],
    ["an id long enough to bloat the index", "c" + "a".repeat(2600)],
    ["an empty string", ""],
    ["a number", 12345],
    ["a Prisma filter object", { startsWith: "c" }],
  ])("rejects %s as a playerId before it reaches the database", async (_label, playerId) => {
    const res = await app.inject({
      method: "POST", url: "/api/session", payload: { playerId },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: "INVALID_REQUEST", error: "Invalid request body" });
    expect(getOrCreateSession).not.toHaveBeenCalled();
  });

  it("rejects unexpected fields rather than ignoring them", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/session", payload: { playerId: PLAYER, admin: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("INVALID_REQUEST");
  });

  it("passes the service's PLAYER_NOT_FOUND on, so the client can mint a new id", async () => {
    getOrCreateSession.mockRejectedValue(new GameError("PLAYER_NOT_FOUND", "Player not found"));
    const res = await app.inject({
      method: "POST", url: "/api/session", payload: { playerId: PLAYER },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("PLAYER_NOT_FOUND");
  });
});

describe("POST /api/guess", () => {
  it("rejects a request with neither a city id nor a name", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/guess", payload: { sessionId: SESSION },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("MISSING_FIELDS");
    expect(evaluateGuess).not.toHaveBeenCalled();
  });

  it("rejects a request with no session", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/guess", payload: { cityId: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("MISSING_FIELDS");
  });

  it("accepts a guess by id and one by name", async () => {
    await app.inject({ method: "POST", url: "/api/guess", payload: { sessionId: SESSION, cityId: 7 } });
    expect(evaluateGuess).toHaveBeenCalledWith(SESSION, { cityId: 7, cityName: undefined });

    await app.inject({ method: "POST", url: "/api/guess", payload: { sessionId: SESSION, city: "Barrie" } });
    expect(evaluateGuess).toHaveBeenCalledWith(SESSION, { cityId: undefined, cityName: "Barrie" });
  });

  it("accepts what the web app sends: an id and the typed name together", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/guess", payload: { sessionId: SESSION, cityId: 7, city: "Barrie" },
    });
    expect(res.statusCode).toBe(200);
  });

  it.each([
    ["a Prisma filter object", { gt: 0 }],
    ["a Prisma list filter", { in: [1, 2, 3] }],
    ["a fraction", 1.5],
    ["a numeric string", "7"],
    ["a boolean", true],
    ["zero", 0],
    ["a number past the integer column", 2 ** 31],
  ])("rejects %s as a cityId", async (_label, cityId) => {
    const res = await app.inject({
      method: "POST", url: "/api/guess", payload: { sessionId: SESSION, cityId },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("INVALID_REQUEST");
    expect(evaluateGuess).not.toHaveBeenCalled();
  });

  it.each([
    ["a Prisma filter object as the sessionId", { sessionId: { not: "x" }, cityId: 1 }],
    ["a sessionId that is not one of ours", { sessionId: "s1", cityId: 1 }],
    ["a name longer than any city", { sessionId: SESSION, city: "x".repeat(101) }],
    ["an empty name", { sessionId: SESSION, city: "" }],
    ["an unexpected field", { sessionId: SESSION, cityId: 1, extra: 1 }],
  ])("rejects %s", async (_label, payload) => {
    const res = await app.inject({ method: "POST", url: "/api/guess", payload });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("INVALID_REQUEST");
    expect(evaluateGuess).not.toHaveBeenCalled();
  });
});

describe("error handling", () => {
  it("turns a GameError into a 400 carrying its code", async () => {
    evaluateGuess.mockRejectedValue(new GameError("SESSION_COMPLETED", "Session already completed"));
    const res = await app.inject({
      method: "POST", url: "/api/guess", payload: { sessionId: SESSION, cityId: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: "SESSION_COMPLETED", error: "Session already completed" });
  });

  it("does not leak internal failures to the client", async () => {
    // A Prisma or connection error names tables, hosts and credentials.
    evaluateGuess.mockRejectedValue(
      new Error('relation "City" does not exist at postgres://maple_app:hunter2@db.internal'),
    );
    const res = await app.inject({
      method: "POST", url: "/api/guess", payload: { sessionId: SESSION, cityId: 1 },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ code: "INTERNAL", error: "Something went wrong" });
    expect(res.body).not.toContain("postgres://");
    expect(res.body).not.toContain("hunter2");
  });

  it("keeps the same shape for a failure in any route", async () => {
    prisma.city.findMany.mockRejectedValue(new Error("pool exhausted"));
    const res = await app.inject({ method: "GET", url: "/api/cities" });
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe("INTERNAL");
  });
});

describe("rate limiting", () => {
  it("caps player creation, which is the one route that grows the database", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) {
      const res = await app.inject({ method: "POST", url: "/api/player", payload: {} });
      codes.push(res.statusCode);
    }
    expect(codes.filter((c) => c === 200)).toHaveLength(5);
    expect(codes.filter((c) => c === 429)).toHaveLength(2);
  });

  it("answers a 429 with a code the web app can translate", async () => {
    let res;
    for (let i = 0; i < 6; i++) res = await app.inject({ method: "POST", url: "/api/player" });
    expect(res!.statusCode).toBe(429);
    expect(res!.json().code).toBe("RATE_LIMITED");
  });

  const player = (headers: Record<string, string>) =>
    app.inject({ method: "POST", url: "/api/player", headers });

  it("ignores a forged X-Forwarded-For, so a client cannot mint itself fresh buckets", async () => {
    // The client controls the leftmost entry; keying on it made both limits
    // useless. Every one of these comes from the same client.
    for (let i = 0; i < 5; i++) {
      expect((await player({ "x-forwarded-for": `203.0.113.${i}, 10.0.0.1` })).statusCode).toBe(200);
    }
    expect((await player({ "x-forwarded-for": "198.51.100.99, 10.0.0.1" })).statusCode).toBe(429);
  });

  it("keys on Fly-Client-IP, so players behind Fly's proxy get their own buckets", async () => {
    for (let i = 0; i < 5; i++) await player({ "fly-client-ip": "203.0.113.7" });
    expect((await player({ "fly-client-ip": "203.0.113.7" })).statusCode).toBe(429);
    // A different player behind the same proxy must not be caught by it.
    expect((await player({ "fly-client-ip": "198.51.100.4" })).statusCode).toBe(200);
  });

  it("groups IPv6 clients by /64, so rotating addresses in one subnet does not help", async () => {
    for (let i = 1; i <= 5; i++) {
      expect((await player({ "fly-client-ip": `2001:db8:1:1::${i}` })).statusCode).toBe(200);
    }
    expect((await player({ "fly-client-ip": "2001:db8:1:1:ffff::6" })).statusCode).toBe(429);
    expect((await player({ "fly-client-ip": "2001:db8:1:2::1" })).statusCode).toBe(200);
  });

  it("treats an IPv4-mapped IPv6 address as the IPv4 client it is", async () => {
    for (let i = 0; i < 5; i++) await player({ "fly-client-ip": "203.0.113.8" });
    expect((await player({ "fly-client-ip": "::ffff:203.0.113.8" })).statusCode).toBe(429);
  });

  it("falls back to the socket address when Fly-Client-IP is not an address", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await player({ "fly-client-ip": `not-an-ip-${i}` })).statusCode).toBe(200);
    }
    expect((await player({ "fly-client-ip": "not-an-ip-again" })).statusCode).toBe(429);
  });
});

describe("security headers", () => {
  // The policy that was verified against the production build in a browser.
  // Loosening it should be a deliberate edit here, not a side effect.
  const CSP =
    "default-src 'none';script-src 'self';style-src 'self';img-src 'self' data:;" +
    "connect-src 'self';font-src 'self';manifest-src 'self';base-uri 'none';" +
    "form-action 'none';object-src 'none';frame-ancestors 'none'";

  it("sends a strict CSP and the hardening headers on API responses", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.headers["content-security-policy"]).toBe(CSP);
    expect(res.headers["strict-transport-security"]).toMatch(/max-age=\d+/);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  });

  it("sends them on errors too, which come from a different code path", async () => {
    prisma.city.findMany.mockRejectedValue(new Error("pool exhausted"));
    const res = await app.inject({ method: "GET", url: "/api/cities" });
    expect(res.statusCode).toBe(500);
    expect(res.headers["content-security-policy"]).toBe(CSP);
  });
});

describe("slow clients", () => {
  it("bounds how long a request may take to arrive, so a stalled body cannot hold a socket forever", () => {
    // Fastify's default is 0, meaning no limit. This is the Node server's own
    // setting, which is what actually answers a stalled request with a 408.
    expect(app.server.requestTimeout).toBe(30_000);
  });
});

describe("serving the web app on the same origin", () => {
  let webRoot: string;
  let served: FastifyInstance;

  beforeEach(async () => {
    webRoot = fs.mkdtempSync(path.join(os.tmpdir(), "maple-web-"));
    fs.writeFileSync(path.join(webRoot, "index.html"), "<!doctype html><title>Maple</title>");
    served = await buildApp({ logger: false, webRoot });
  });

  afterEach(async () => {
    await served.close();
    fs.rmSync(webRoot, { recursive: true, force: true });
  });

  it("returns index.html for a client-side route", async () => {
    const res = await served.inject({ method: "GET", url: "/some/deep/link" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<title>Maple</title>");
  });

  it("keeps unmatched API routes as JSON, so fetch() does not parse HTML", async () => {
    const res = await served.inject({ method: "GET", url: "/api/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ code: "NOT_FOUND", error: "Not found" });
  });

  it("does not serve the SPA for a non-GET request", async () => {
    const res = await served.inject({ method: "POST", url: "/some/deep/link", payload: {} });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("NOT_FOUND");
  });

  it("compresses large static assets such as the province outlines", async () => {
    const outlines = JSON.stringify({
      type: "FeatureCollection",
      features: Array.from({ length: 200 }, (_, i) => ({
        type: "Feature",
        properties: { name: `Province ${i}` },
        geometry: { type: "Polygon", coordinates: [[[-79.1 - i, 43.6], [-79.2, 43.7 + i], [-79.1 - i, 43.6]]] },
      })),
    });
    fs.writeFileSync(path.join(webRoot, "canada-provinces.geojson"), outlines);

    const res = await served.inject({
      method: "GET", url: "/canada-provinces.geojson", headers: { "accept-encoding": "br, gzip" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.rawPayload.length).toBeLessThan(outlines.length / 3);
    expect(zlib.brotliDecompressSync(res.rawPayload).toString()).toBe(outlines);
  });

  it("sends the security headers with the page and the SPA fallback", async () => {
    for (const url of ["/", "/index.html", "/some/deep/link"]) {
      const res = await served.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    }
  });

  it("still serves the API when it is also serving the front end", async () => {
    const res = await served.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
  });
});
