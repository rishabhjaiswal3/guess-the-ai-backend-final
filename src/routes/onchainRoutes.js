/**
 * Public on-chain metadata (contract addresses, explorer links).
 */

import { onchainConfigHandler } from '../controllers/onchainController.js';

export default function onchainRoutes(app) {
  app.get('/api/onchain/config', onchainConfigHandler);
}
