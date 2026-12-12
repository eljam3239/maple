import crypto from "node:crypto";
import { prisma } from "../db";

// Names of guessable cities are not secret — only the daily target is hidden.
// Shipping the full list lets the client offer instant autocomplete without a
// round-trip per keystroke. The `id` lets the client submit an unambiguous
// guess (two provinces can share a city name, e.g. Windsor ON vs NS). Ordered
// by population so the more prominent city ranks first when names tie.
export async function listCities() {
  const cities = await prisma.city.findMany({
    where: { guessable: true },
    select: { id: true, name: true, province: true, aliases: true },
    orderBy: { population: "desc" },
  });

  return cities;
}

/** The serialized city list, ready to send, and its strong validator. */
export interface CityList {
  body: string;
  etag: string;
}

export interface CityListCacheOptions {
  /** How long a loaded list is served before the database is asked whether it changed. */
  revalidateAfterMs?: number;
  /** Called when a check fails and the cached list is served instead. */
  onStaleServed?: (err: unknown) => void;
}

export interface CityListCache {
  get(): Promise<CityList>;
}

/**
 * The city list, read from the database once and then served from memory.
 *
 * Every page load fetches this list, and querying it each time moved about
 * 140 KB out of Supabase per load. The Free Plan's 5 GB monthly egress then
 * lasts roughly 36,000 page loads, and going over quota can restrict every
 * project in the Supabase organization, not just this one.
 *
 * The rows change only when `pnpm seed` runs, and that reassigns every city id,
 * so a list kept forever would make players submit ids that point at the wrong
 * cities. Instead, every few minutes a request checks a fingerprint of the
 * guessable pool (row count and highest id; about 1 KB on the wire, so roughly
 * 10 MB a month per machine) and reloads the full list only when it differs. A reseed always raises the highest id,
 * because Postgres sequences do not rewind on delete.
 *
 * Why memory rather than a static JSON file built at build or seed time: the
 * ids are assigned by the database at seed time, so a file built from the
 * committed city data cannot know them, and a file written by the seed would
 * have to be committed and redeployed in step with every reseed or silently
 * disagree with the database. Memory keeps the database the only source of
 * truth, at the cost of one query per machine per boot.
 */
export function createCityListCache(options: CityListCacheOptions = {}): CityListCache {
  const { revalidateAfterMs = 5 * 60 * 1000, onStaleServed } = options;

  let cached: { list: CityList; fingerprint: string; checkedAt: number } | undefined;
  // Concurrent requests share one database round-trip rather than each
  // starting their own, which matters most on a cold start under load.
  let inFlight: Promise<CityList> | undefined;

  async function refresh(): Promise<CityList> {
    try {
      const fingerprint = await poolFingerprint();
      if (cached && cached.fingerprint === fingerprint) {
        cached.checkedAt = Date.now();
        return cached.list;
      }

      const cities = await listCities();
      const body = JSON.stringify(cities);
      const list = { body, etag: strongEtag(body) };

      // An empty pool only happens mid-seed (the rows are deleted before the
      // new ones are inserted) or on an unseeded database. Caching it would
      // keep autocomplete empty for minutes after the seed finishes.
      if (cities.length > 0) cached = { list, fingerprint, checkedAt: Date.now() };
      return list;
    } catch (err) {
      // Once a list has loaded, a database outage must not take autocomplete
      // down with it: serve what we have and try again after the interval.
      if (!cached) throw err;
      cached.checkedAt = Date.now();
      onStaleServed?.(err);
      return cached.list;
    }
  }

  return {
    get() {
      if (cached && Date.now() - cached.checkedAt < revalidateAfterMs) {
        return Promise.resolve(cached.list);
      }
      inFlight ??= refresh().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
  };
}

/** Changes whenever the guessable pool is reseeded or resized. */
async function poolFingerprint(): Promise<string> {
  const { _count, _max } = await prisma.city.aggregate({
    where: { guessable: true },
    _count: { _all: true },
    _max: { id: true },
  });
  return `${_count._all}:${_max.id ?? 0}`;
}

function strongEtag(body: string): string {
  return `"${crypto.createHash("sha256").update(body).digest("base64url")}"`;
}
