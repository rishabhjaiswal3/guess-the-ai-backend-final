import { getKultPoints } from '../services/kultPointsClient.js';

function walletFrom(req) {
  return req.query.walletAddress || req.query.wallet || req.body.walletAddress || req.body.wallet;
}

function sendError(res, err) {
  return res.status(err.statusCode || 502).json({
    success: false,
    error: err.message || 'Kult Points request failed',
  });
}

export default function kultPointsRoutes(app) {
  app.get('/api/kult-points', async (req, res) => {
    try {
      const data = await getKultPoints(walletFrom(req));
      return res.json({ success: true, data });
    } catch (err) {
      return sendError(res, err);
    }
  });
}
