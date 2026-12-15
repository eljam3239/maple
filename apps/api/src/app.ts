import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import compress from "@fastify/compress";
import helmet from "@fastify/helmet";
import rateLimit, { normalizeIP } from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { GameError } from "./errors";
import { prisma } from "./db";
import { evaluateGuess } from "./services/guess";
import { createPlayer, getOrCreateSession } from "./services/session";
import { createCityListCache } from "./services/cities";

export interface BuildOptions {
  /** Fastify's request logger. Off in tests, on in the real server. */
  logger?: boolean;
  /**
   * Directory holding the built web app. When set, it is served from the same
   * origin as the API. Defaults to WEB_ROOT.
   */
  webRoot?: string;
}

/**
 * The address to rate limit a request by.
 *
 * Fly's edge proxy terminates every connection and sets `Fly-Client-IP` to
 * "the IP address of the client from the perspective of Fly Proxy"
 * (docs.fly.io/networking/request-headers). The limiter used to key on the
 * first `X-Forwarded-For` entry instead, which is whatever the client chooses:
 * a random value per request got a fresh bucket every time, so neither limit
 * held at all. Fly's docs do not spell out that a client-sent `Fly-Client-IP`
 * is replaced, so after a deploy, send one request with a made-up value and
 * check that `x-ratelimit-remaining` keeps counting down your real bucket.
 *
 * Without the header (local runs, tests) the socket address is the client.
 * A header that is not an IP address is ignored rather than trusted as a key.
 *
 * IPv6 addresses are grouped by /64, as the plugin's default key generator
 * does (it skips that step when a custom generator is supplied): one
 * subscriber is typically handed a whole /64, so per-address buckets would let
 * a single client rotate through billions of them.
 */
export function clientKey(req: FastifyRequest): string {
  const header = req.headers["fly-client-ip"];
  const flyIp = typeof header === "string" ? header.trim() : "";
  return normalizeIP(isIP(flyIp) ? flyIp : req.ip);
}

// The shape of every id this API hands out: Prisma's cuid(), a "c" followed by
// lowercase base-36 (25 characters today). Validating it keeps arbitrary
// strings, up to the 1 MB body limit, out of queries and indexes. Change it if
// the id default in schema.prisma ever changes.
const ID = { type: "string", pattern: "^c[a-z0-9]{20,32}$" } as const;

// Request bodies. `additionalProperties: false` (with removeAdditional off,
// below) rejects anything unexpected, and the types stop a JSON object posing
// as an id: `{"cityId": {"in": [1, 2]}}` used to reach Prisma as a filter.
// No `type` on the player body: the web app posts with no body at all, which
// `type: "object"` would reject. A body that is an object must still be empty.
const playerBody = { additionalProperties: false } as const;

const sessionBody = {
  type: "object",
  additionalProperties: false,
  required: ["playerId"],
  properties: { playerId: ID },
} as const;

const guessBody = {
  type: "object",
  additionalProperties: false,
  required: ["sessionId"],
  // A guess names its city by id (from the autocomplete) or by name.
  anyOf: [{ required: ["cityId"] }, { required: ["city"] }],
  properties: {
    sessionId: ID,
    // City.id is a Postgres integer, so anything past its range is not a city.
    cityId: { type: "integer", minimum: 1, maximum: 2147483647 },
    city: { type: "string", minLength: 1, maxLength: 100 },
  },
} as const;

/**
 * Build the server without listening on a port.
 *
 * Separated from `server.ts` so tests can drive the real routes, plugins and
 * error handling through `app.inject()` — no socket, no port, no teardown.
 */
export async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  const { logger = true, webRoot = process.env.WEB_ROOT } = options;

  const app = Fastify({
    logger,
    ajv: {
      customOptions: {
        // Fastify's defaults silently strip unknown fields and coerce types
        // ("7" becomes 7, true becomes 1). Reject instead, so a schema means
        // exactly what it says.
        removeAdditional: false,
        coerceTypes: false,
      },
    },
    // Fastify's default is 0, no limit at all: a client that sends headers and
    // then trickles (or never sends) the body holds a socket and its memory
    // forever. Every real request here is a few hundred bytes, so 30 seconds is
    // generous for the slowest phone connection and still bounds the damage.
    requestTimeout: 30_000,
  });

  /**
   * Turn a thrown error into a response.
   *
   * A GameError is an expected outcome of play ("already completed"), so its
   * code and message go to the client. Anything else is a bug or an outage: it
   * is logged with its stack and the client gets a generic 500, because
   * internal messages leak schema and connection details.
   */
  function fail(res: FastifyReply, err: unknown) {
    if (err instanceof GameError) {
      return res.status(400).send({ code: err.code, error: err.message });
    }
    app.log.error(err);
    return res.status(500).send({ code: "INTERNAL", error: "Something went wrong" });
  }

  // Security headers on every response, API and static files alike.
  //
  // The CSP allows only same-origin scripts, styles, data and images (plus
  // data: images), because that is all the app loads: no CDNs, fonts,
  // analytics or inline scripts. It was checked against the production build
  // by playing a full game in a browser with no CSP violations. React's style
  // props go through the CSSOM rather than inline style attributes, so
  // style-src 'self' does not break them. Adding a third-party resource means
  // adding its origin here.
  //
  // frame-ancestors 'none' (plus X-Frame-Options for older browsers) stops the
  // game being framed for clickjacking. HSTS is redundant on fly.dev, which is
  // preloaded through .dev, but protects a custom domain if one is added.
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        manifestSrc: ["'self'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    xFrameOptions: { action: "deny" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  });

  // Blunt per-IP ceiling. The game is anonymous, so there is no better key than
  // the address; the limit is set well above what a person clicking through a
  // puzzle can reach. The buckets live in this process's memory, so running N
  // machines multiplies every limit by N.
  await app.register(rateLimit, {
    max: 120,
    timeWindow: "1 minute",
    keyGenerator: clientKey,
    // Carry a stable code, like every other API error, so the web app can
    // show a translated message instead of the plugin's English text.
    errorResponseBuilder: (_req, ctx) =>
      Object.assign(new Error(`Rate limit exceeded, retry in ${ctx.after}`), {
        statusCode: ctx.statusCode,
        code: "RATE_LIMITED",
      }),
  });

  // Compress responses: the city list (~190 KB of JSON) and the province
  // outlines (~700 KB of GeoJSON) shrink to a fifth or less, which is most of
  // what a first visit downloads. Registered before every route, including
  // the static ones below, because it attaches itself to routes as they are
  // added. Brotli runs at the plugin's quality 4 (about 6 ms for the outlines);
  // maximum quality saves another quarter but takes over half a second each.
  //
  // Request decompression stays off: the client never sends compressed
  // bodies, and inflating them would only give a script a cheap way to make
  // this process spend CPU.
  await app.register(compress, {
    encodings: ["br", "gzip"],
    globalDecompression: false,
  });

  await app.register(async (api) => {
    // A body that fails its route schema becomes a GameError, so it gets the
    // same {code, error} shape as every other rejection. A missing field keeps
    // its long-standing code; anything else (wrong type, malformed id, extra
    // field) is INVALID_REQUEST. Other errors, such as the rate limiter's
    // 429, go on to Fastify's default handler.
    api.setErrorHandler((err: FastifyError, _req, res) => {
      if (!err.validation) throw err;
      const missing = err.validation.some((e) => e.keyword === "required");
      return fail(
        res,
        missing
          ? new GameError("MISSING_FIELDS", "Missing required fields")
          : new GameError("INVALID_REQUEST", "Invalid request body"),
      );
    });

    // Health, and incidentally the keep-alive. Supabase pauses Free Plan
    // projects after ~7 days of low activity, and a paused project has to be
    // restored by hand from the dashboard — so the game would simply be down
    // until someone noticed. Fly probes this endpoint every 30s, so touching
    // the database here means the project never sits idle.
    //
    // Throttled to one query every 5 minutes (~288/day rather than ~2,880), and
    // it always answers 200: if the database is unreachable, restarting this
    // machine would not fix it, and a restart loop during a database blip is
    // worse than serving a degraded status.
    let lastPing = 0;
    let dbState: "ok" | "unreachable" | "unchecked" = "unchecked";
    const PING_INTERVAL_MS = 5 * 60 * 1000;

    api.get("/health", async () => {
      if (Date.now() - lastPing > PING_INTERVAL_MS) {
        lastPing = Date.now();
        try {
          await prisma.$queryRaw`SELECT 1`;
          dbState = "ok";
        } catch (err) {
          dbState = "unreachable";
          app.log.error({ err }, "health check could not reach the database");
        }
      }
      return { status: "maple-map API running", db: dbState };
    });

    // Served from memory (see createCityListCache) with a strong ETag.
    // `no-cache` makes the browser revalidate on every load instead of reusing
    // its copy blindly: a reseed reassigns city ids, and a stale list would
    // submit guesses for the wrong cities. An unchanged list costs a bodiless
    // 304 rather than the whole list again.
    const cityList = createCityListCache();

    api.get("/cities", async (req, res) => {
      try {
        const { body, etag } = await cityList.get();
        res.header("cache-control", "public, no-cache").header("etag", etag);
        if (matchesEtag(req.headers["if-none-match"], etag)) {
          return res.status(304).send();
        }
        return res.type("application/json; charset=utf-8").send(body);
      } catch (err) {
        return fail(res, err);
      }
    });

    // Tighter than the global limit: each call writes a Player row, so this is
    // the one endpoint where a script can grow the database unboundedly.
    api.post("/player", {
      config: { rateLimit: { max: 5, timeWindow: "1 hour" } },
      schema: { body: playerBody },
    }, async (req, res) => {
      try {
        res.send(await createPlayer());
      } catch (err) {
        return fail(res, err);
      }
    });

    api.post<{ Body: { playerId: string } }>("/session", {
      schema: { body: sessionBody },
    }, async (req, res) => {
      try {
        res.send(await getOrCreateSession(req.body.playerId));
      } catch (err) {
        return fail(res, err);
      }
    });

    api.post<{ Body: { sessionId: string; cityId?: number; city?: string } }>("/guess", {
      schema: { body: guessBody },
    }, async (req, res) => {
      try {
        const { sessionId, cityId, city } = req.body;
        res.send(await evaluateGuess(sessionId, { cityId, cityName: city }));
      } catch (err) {
        return fail(res, err);
      }
    });
  }, { prefix: "/api" });

  // Static front end, if this process is also serving it.
  if (webRoot && fs.existsSync(webRoot)) {
    await app.register(fastifyStatic, { root: path.resolve(webRoot) });

    // Single-page app: unmatched GETs return index.html so client-side routes
    // and refreshes work. Anything under /api that got here is a genuine 404
    // and must stay JSON — returning HTML would make fetch() parse garbage.
    app.setNotFoundHandler((req, res) => {
      if (req.url.startsWith("/api/") || req.method !== "GET") {
        return res.status(404).send({ code: "NOT_FOUND", error: "Not found" });
      }
      return res.sendFile("index.html");
    });
    app.log.info(`serving web app from ${path.resolve(webRoot)}`);
  }

  return app;
}

/**
 * Whether an If-None-Match header names this ETag.
 *
 * If-None-Match uses weak comparison (RFC 9110, section 13.1.2), so a `W/`
 * prefix is ignored. That also covers proxies that weaken the tag when they
 * re-encode the body.
 */
function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}
