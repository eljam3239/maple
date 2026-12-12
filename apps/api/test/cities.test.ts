import { beforeEach, describe, expect, it, vi } from "vitest";

const { prisma } = vi.hoisted(() => ({
  prisma: { city: { findMany: vi.fn(), aggregate: vi.fn() } },
}));
vi.mock("../src/db", () => ({ prisma }));

const { listCities, createCityListCache } = await import("../src/services/cities");

beforeEach(() => vi.clearAllMocks());

describe("listCities", () => {
  it("ships only the guessable pool, most populous first", async () => {
    prisma.city.findMany.mockResolvedValue([]);
    await listCities();

    expect(prisma.city.findMany).toHaveBeenCalledWith({
      where: { guessable: true },
      select: { id: true, name: true, province: true, aliases: true },
      orderBy: { population: "desc" },
    });
  });

  it("never selects the fields that would give the answer away", async () => {
    // Latitude, longitude and population are what the hints are derived from;
    // shipping them would let a client solve the puzzle offline.
    prisma.city.findMany.mockResolvedValue([]);
    await listCities();

    const { select } = prisma.city.findMany.mock.calls[0][0];
    expect(select).not.toHaveProperty("latitude");
    expect(select).not.toHaveProperty("longitude");
    expect(select).not.toHaveProperty("population");
    expect(select).not.toHaveProperty("answerable");
  });

  it("returns the rows as the autocomplete expects them", async () => {
    const rows = [{ id: 1, name: "Toronto", province: "Ontario", aliases: [] }];
    prisma.city.findMany.mockResolvedValue(rows);
    expect(await listCities()).toEqual(rows);
  });
});

describe("createCityListCache", () => {
  const TORONTO = { id: 1, name: "Toronto", province: "Ontario", aliases: [] };
  const pool = (count: number, maxId: number | null) => ({ _count: { _all: count }, _max: { id: maxId } });

  beforeEach(() => {
    prisma.city.findMany.mockResolvedValue([TORONTO]);
    prisma.city.aggregate.mockResolvedValue(pool(1, 1));
  });

  it("serves the list as ready-to-send JSON with an ETag derived from it", async () => {
    const a = await createCityListCache().get();
    expect(JSON.parse(a.body)).toEqual([TORONTO]);

    prisma.city.findMany.mockResolvedValue([{ ...TORONTO, name: "Toronto!" }]);
    const b = await createCityListCache().get();
    expect(b.etag).not.toBe(a.etag);
    expect((await createCityListCache().get()).etag).toBe(b.etag);
  });

  it("shares one load between requests that arrive before the first finishes", async () => {
    // A cold machine taking a burst should not run the full query per request.
    const cache = createCityListCache();
    const lists = await Promise.all(Array.from({ length: 10 }, () => cache.get()));
    expect(prisma.city.findMany).toHaveBeenCalledTimes(1);
    expect(new Set(lists.map((l) => l.etag)).size).toBe(1);
  });

  it("does not cache an empty pool, so a list read mid-seed is not kept", async () => {
    prisma.city.findMany.mockResolvedValueOnce([]);
    prisma.city.aggregate.mockResolvedValueOnce(pool(0, null));
    const cache = createCityListCache();

    expect(JSON.parse((await cache.get()).body)).toEqual([]);
    expect(JSON.parse((await cache.get()).body)).toEqual([TORONTO]);
  });

  it("surfaces a failed first load and retries on the next request", async () => {
    prisma.city.findMany.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const cache = createCityListCache();

    await expect(cache.get()).rejects.toThrow("ECONNREFUSED");
    expect(JSON.parse((await cache.get()).body)).toEqual([TORONTO]);
  });

  it("serves the cached list, and reports why, when a reload after a change fails", async () => {
    const onStaleServed = vi.fn();
    const cache = createCityListCache({ revalidateAfterMs: 0, onStaleServed });
    const first = await cache.get();

    prisma.city.aggregate.mockResolvedValue(pool(1, 2));
    prisma.city.findMany.mockRejectedValueOnce(new Error("pool exhausted"));
    expect(await cache.get()).toEqual(first);
    expect(onStaleServed).toHaveBeenCalledWith(expect.objectContaining({ message: "pool exhausted" }));

    // The next check finds the change again and loads it.
    prisma.city.findMany.mockResolvedValue([{ ...TORONTO, id: 2 }]);
    expect(JSON.parse((await cache.get()).body)).toEqual([{ ...TORONTO, id: 2 }]);
  });

  it("fingerprints only the guessable pool", async () => {
    await createCityListCache().get();
    expect(prisma.city.aggregate).toHaveBeenCalledWith({
      where: { guessable: true },
      _count: { _all: true },
      _max: { id: true },
    });
  });
});
