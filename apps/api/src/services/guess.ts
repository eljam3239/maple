import { prisma } from "../db";
import { distanceKm, getDirection } from "../utils/geo";
import { computeProvinceDistance } from "../utils/provinces";
import { computeStats } from "./stats";
import { MAX_GUESSES } from "@maple/types";
import { GameError } from "../errors";

export async function evaluateGuess(
  sessionId: string,
  guess: { cityId?: number; cityName?: string }
) {
  // 1. Look up the session
  const session = await prisma.gameSession.findUnique({
    where: { id: sessionId },
  });

  if (!session) {
    throw new GameError("SESSION_NOT_FOUND", "Session not found");
  }

  // A cheap early answer for the common case. The check that holds under
  // concurrency is the locked one in step 5, which also enforces the cap.
  if (session.completed) {
    throw new GameError("SESSION_COMPLETED", "Session already completed");
  }

  // 2. Look up the guessed city. The client normally sends an id (picked from
  // the autocomplete), which is unambiguous even when two provinces share a
  // name. A bare name is still accepted as a fallback for free-typed guesses.
  // A free-typed name must also match the accent-free aliases the autocomplete
  // offers — 95 cities carry one, so without this "Montreal" is rejected while
  // "Montréal" is accepted. Raw SQL because Prisma's array `has` is
  // case-sensitive and cannot be folded. Most populous wins when names tie.
  const byName = async (name: string) =>
    (
      await prisma.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM "City"
        WHERE guessable
          AND (lower(name) = lower(${name})
               OR EXISTS (SELECT 1 FROM unnest(aliases) a WHERE lower(a) = lower(${name})))
        ORDER BY population DESC
        LIMIT 1`
    )[0];

  const namedId = guess.cityId ? undefined : guess.cityName ? (await byName(guess.cityName))?.id : undefined;
  const lookupId = guess.cityId ?? namedId;

  const guessedCity = lookupId
    ? await prisma.city.findFirst({ where: { id: lookupId, guessable: true } })
    : null;

  if (!guessedCity) {
    throw new GameError("CITY_NOT_FOUND", "City not found");
  }

  // 3. Look up the target city
  const targetCity = await prisma.city.findUnique({
    where: { id: session.targetCityId },
  });

  if (!targetCity) {
    throw new Error("Target city not found");
  }

  // 4. Calculate distance & direction
  const correct = guessedCity.id === targetCity.id;

  const distance = distanceKm(
    guessedCity.latitude,
    guessedCity.longitude,
    targetCity.latitude,
    targetCity.longitude
  );

  const direction = getDirection(
    guessedCity.latitude,
    guessedCity.longitude,
    targetCity.latitude,
    targetCity.longitude
  );

  // 5. Save the guess and resolve end-of-game in one transaction that holds
  // the session row lock. Without it, guesses sent in parallel all read the
  // same count before any of them is stored: the 13-guess cap was exceeded (40
  // parallel guesses were all accepted), and no request saw itself as the 13th,
  // so the session never completed and the answer was never revealed. With the
  // lock, concurrent guesses on one session queue up and each sees the last.
  // The game is over when solved, or when this guess exhausts the MAX_GUESSES
  // budget (a loss).
  const { guessesUsed, gameOver } = await prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<Array<{ completed: boolean }>>`
      SELECT completed FROM "GameSession" WHERE id = ${sessionId} FOR UPDATE`;
    if (!locked) {
      throw new GameError("SESSION_NOT_FOUND", "Session not found");
    }
    if (locked.completed) {
      throw new GameError("SESSION_COMPLETED", "Session already completed");
    }

    const priorGuesses = await tx.guess.count({ where: { sessionId } });
    if (priorGuesses >= MAX_GUESSES) {
      throw new GameError("NO_GUESSES_REMAINING", "No guesses remaining");
    }

    await tx.guess.create({
      data: {
        sessionId,
        cityId: guessedCity.id,
        distanceKm: distance,
        direction,
        correct,
      },
    });

    const used = priorGuesses + 1;
    const over = correct || used >= MAX_GUESSES;
    if (over) {
      await tx.gameSession.update({
        where: { id: sessionId },
        data: { completed: true },
      });
    }
    return { guessesUsed: used, gameOver: over };
  });

  const guessesRemaining = MAX_GUESSES - guessesUsed;

  // Read after the commit, so the finished game is counted.
  const stats = gameOver ? await computeStats(session.playerId) : undefined;

  let populationHint: "larger" | "smaller" | "equal" = "equal";
  if (guessedCity.population < targetCity.population) populationHint = "larger";
  else if (guessedCity.population > targetCity.population) populationHint = "smaller";

  return {
    correct,
    city: guessedCity.name,
    distanceKm: distance,
    direction,
    provinceMatch: guessedCity.province === targetCity.province,
    province: guessedCity.province,
    provinceDistance: computeProvinceDistance(guessedCity.province, targetCity.province),
    populationHint,
    latitude: guessedCity.latitude,
    longitude: guessedCity.longitude,
    gameOver,
    won: correct,
    guessesRemaining,
    // Reveal the target only once the game is over.
    answer: gameOver
      ? {
          name: targetCity.name,
          province: targetCity.province,
          latitude: targetCity.latitude,
          longitude: targetCity.longitude,
        }
      : undefined,
    stats,
  };
}
