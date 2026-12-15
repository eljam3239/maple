import { prisma } from "../db";
import { getOrCreateDailyPuzzle } from "./puzzle";
import { computeProvinceDistance } from "../utils/provinces";
import { computeStats } from "./stats";
import { GameError } from "../errors";

export async function createPlayer() {
  const player = await prisma.player.create({ data: {} });
  return { playerId: player.id };
}

export async function getOrCreateSession(playerId: string) {
  // Players are only ever minted by /api/player, which is rate limited because
  // it writes a row. This route used to create a player for any id it had not
  // seen, which let a script grow the database without limit and gave every
  // client that sent the same id (the web app once stored the string
  // "undefined") one shared game. An unknown id is now an error the client
  // recovers from by minting a fresh player.
  const player = await prisma.player.findUnique({ where: { id: playerId } });
  if (!player) {
    throw new GameError("PLAYER_NOT_FOUND", "Player not found");
  }

  const puzzle = await getOrCreateDailyPuzzle();
  const today = puzzle.date;

  const findSession = () =>
    prisma.gameSession.findUnique({
      where: {
        playerId_puzzleDate: {
          playerId,
          puzzleDate: today,
        },
      },
      include: {
        guesses: {
          include: { city: true },
          orderBy: { createdAt: "asc" },
        },
      },
    });

  // Check for existing session for this player + today
  let existing = await findSession();

  if (!existing) {
    // A first visit can arrive as several requests at once (two tabs, a
    // double-mounted effect). They all miss the lookup above and race to insert
    // the same (player, date) row; exactly one wins. The losers read back the
    // winner's session instead of failing, as getOrCreateDailyPuzzle does.
    try {
      const session = await prisma.gameSession.create({
        data: {
          playerId,
          puzzleDate: today,
          targetCityId: puzzle.cityId,
        },
      });

      return {
        sessionId: session.id,
        puzzleDate: session.puzzleDate,
        completed: false,
        won: false,
        stats: await computeStats(playerId),
        guesses: [],
      };
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
      existing = await findSession();
      if (!existing) throw err;
    }
  }

  // Look up target city to enrich guess data
  const targetCity = await prisma.city.findUnique({
    where: { id: existing.targetCityId },
  });

  const won = existing.guesses.some((g) => g.correct);

  return {
    sessionId: existing.id,
    puzzleDate: existing.puzzleDate,
    completed: existing.completed,
    won,
    // Reveal the target only once the game is over.
    answer:
      existing.completed && targetCity
        ? {
            name: targetCity.name,
            province: targetCity.province,
            latitude: targetCity.latitude,
            longitude: targetCity.longitude,
          }
        : undefined,
    stats: await computeStats(playerId),
    guesses: existing.guesses.map((g) => {
      let populationHint: "larger" | "smaller" | "equal" = "equal";
      if (targetCity) {
        if (g.city.population < targetCity.population) populationHint = "larger";
        else if (g.city.population > targetCity.population) populationHint = "smaller";
      }
      return {
        city: g.city.name,
        correct: g.correct,
        distanceKm: g.distanceKm,
        direction: g.direction,
        provinceMatch: targetCity ? g.city.province === targetCity.province : false,
        province: g.city.province,
        provinceDistance: targetCity ? computeProvinceDistance(g.city.province, targetCity.province) : 99,
        populationHint,
        latitude: g.city.latitude,
        longitude: g.city.longitude,
      };
    }),
  };
}
