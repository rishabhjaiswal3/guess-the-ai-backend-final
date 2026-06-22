/**
 * On-chain public config for frontend transaction showcase.
 */

import { getOnchainPublicConfig } from '../lib/onchain/index.js';
import { sendSuccess } from '../utils/response.js';

export async function onchainConfigHandler(_req, res) {
  return sendSuccess(res, getOnchainPublicConfig());
}
