import { Router } from 'express';

import type { MarketDataService } from '../services/marketData.js';

export function createMarketsRouter(service: MarketDataService): Router {
  const router = Router();
  router.get('/', async (request, response, next) => {
    try {
      const forceRefresh = request.query.refresh === 'true';
      response.json(await service.rankings(forceRefresh));
    } catch (error) {
      next(error);
    }
  });
  return router;
}
