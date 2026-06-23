import { adjustKultPoints } from './kultPointsClient.js';

const DEFAULT_GUESS_THE_AI_WEIGHT = 0.8;

function readWeight() {
  const raw = process.env.KULT_POINTS_WEIGHT_GUESS_THE_AI ?? process.env.GUESS_THE_AI_KULT_POINTS_WEIGHT;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_GUESS_THE_AI_WEIGHT;
}

function normalizeScoreDelta(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, numeric);
}

export function calculateGuessTheAiKultPoints(scoreDelta) {
  const points = normalizeScoreDelta(scoreDelta);
  const weight = readWeight();
  return {
    points,
    weight,
    amount: points * weight,
  };
}

export async function awardGuessTheAiKultPoints(walletAddress, scoreDelta, metadata = {}) {
  const award = calculateGuessTheAiKultPoints(scoreDelta);
  if (!walletAddress || award.amount <= 0) {
    return { skipped: true, ...award };
  }

  try {
    const balance = await adjustKultPoints({
      walletAddress,
      action: 'give',
      amount: award.amount,
    });
    return {
      success: true,
      ...award,
      balance,
      ...metadata,
    };
  } catch (error) {
    console.error('[KultPointsAward] failed to award Guess The AI KP:', {
      walletAddress,
      scoreDelta,
      amount: award.amount,
      error: error?.message || error,
    });
    return {
      success: false,
      ...award,
      error: error?.message || 'Kult Points award failed',
      ...metadata,
    };
  }
}
