import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { GameError } from "../src/errors";

const { prisma } = vi.hoisted(() => ({ prisma: { $queryRaw: vi.fn() } }));
vi.mock("../src/db", () => ({ prisma }));

const { listCities, createPlayer, getOrCreateSession, evaluateGuess } = vi.hoisted(() => ({
  listCities: vi.fn(),
  createPlayer: vi.fn(),
  getOrCreateSession: vi.fn(),
  evaluateGuess: vi.fn(),
}));
vi.mock("../src/services/cities", () => ({ listCities }));
vi.mock("../src/services/session", () => ({ createPlayer, getOrCreateSession }));
vi.mock("../src/services/guess", () => ({ evaluateGuess }));

const { buildApp } = await import("../src/app");

// Ids shaped like the ones the API hands out (Prisma cuid()).
const PLAYER = "cmxjnpche001zt6ulaca6pty9";
const SESSION = "cmxjnpchf0020t6ul1a2b3c4d";

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  prisma.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
  listCities.mockResolvedValue([]);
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
  it("serves the guessable list", async () => {
    listCities.mockResolvedValue([{ id: 1, name: "Toronto", province: "Ontario", aliases: [] }]);
    const res = await app.inject({ method: "GET", url: "/api/cities" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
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
    listCities.mockRejectedValue(new Error("pool exhausted"));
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

  it("still serves the API when it is also serving the front end", async () => {
    const res = await served.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
  });
});
