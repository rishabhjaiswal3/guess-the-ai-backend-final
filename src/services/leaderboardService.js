/**
 * Leaderboard Service
 * Business logic for leaderboard operations
 * Max 150 lines per function, max 3 parameters
 */

import { topAllTime } from '../lib/leaderboard.js';
import { flushDirtyUsers } from '../lib/docCache.js';
import { flushGateUsers, getGateWalletLeaderboard } from './gate.js';
import { users } from '../lib/mongo.js';
import { recordSeasonScore } from '../lib/onchain/index.js';

/**
 * Get all-time leaderboard with pagination
 * @param {Object} params - Parameters object
 * @param {number} params.limit - Max entries per page
 * @param {number} params.page - Page number (1-based)
 * @param {string} params.currentWallet - Optional wallet for user rank
 * @returns {Promise<Object>} Leaderboard result with pagination
 */
export async function getAllTimeLeaderboard({ limit = 10, page = 1, currentWallet = null }) {
  // Flush dirty users to ensure fresh data
  await flushDirtyUsers().catch(err => {
    console.warn('[LeaderboardService] Flush failed:', err);
  });

  // Sync caller's current score to the on-chain leaderboard contract (fire-and-forget)
  if (currentWallet) {
    syncWalletScoreOnchain(currentWallet).catch(err => {
      console.warn('[LeaderboardService] Onchain score sync error:', err?.message || err);
    });
  }

  return await topAllTime(limit, page, currentWallet);
}

async function syncWalletScoreOnchain(walletAddress) {
  const userDoc = await users.findOne(
    { walletAddress },
    { projection: { correctAnswers: 1 } }
  );
  if (!userDoc || userDoc.correctAnswers == null) return;
  const result = await recordSeasonScore({ walletAddress, totalCorrect: userDoc.correctAnswers });
  if (result?.error) {
    console.warn('[LeaderboardService] Onchain season score failed:', result.error?.shortMessage || result.error?.message);
  }
}

/**
 * Get gate users leaderboard with pagination
 * @param {Object} params - Parameters object
 * @param {number} params.limit - Max entries per page
 * @param {string} params.type - Filter type ('all' or specific)
 * @param {number} params.page - Page number (1-based)
 * @param {string} params.currentWallet - Optional wallet for user rank
 * @returns {Promise<Object>} Leaderboard result with pagination
 */
export async function getGateUsersLeaderboard({ limit = 10, type = 'all', page = 1, currentWallet = null }) {
  // Flush gate users to ensure fresh data
  await flushGateUsers().catch(err => {
    console.warn('[LeaderboardService] Gate flush failed:', err);
  });

  const result = await getGateWalletLeaderboard(limit, type, page, currentWallet);

  return {
    success: true,
    data: result.data,
    pagination: result.pagination,
    currentUserRank: result.currentUserRank
  };
}
