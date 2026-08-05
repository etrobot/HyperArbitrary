import { Router } from 'express';

import { APP_VERSION } from '../../../shared/constants.js';
import type { HealthPayload } from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';
import { SCHEMA_VERSION } from '../db/schema.js';
import type { MarketRepository } from '../repositories/markets.js';
import type { PaperTradingService } from '../services/paperTrading.js';
import type { PaperTradingScheduler } from '../services/scheduler.js';

export function createHealthRouter(
  database: DatabaseClient,
  markets: MarketRepository,
  paper?: PaperTradingService,
  paperScheduler?: PaperTradingScheduler | null,
): Router {
  const router = Router();
  router.get('/', (_request, response) => {
    const payload: HealthPayload = {
      status: 'ok',
      service: 'hyperarbitrary',
      version: APP_VERSION,
      schemaVersion: SCHEMA_VERSION,
      databasePath: database.path,
      latestSnapshotAt: markets.latestSnapshotAt(),
      paperAccountId: paper?.account()?.id ?? null,
      paperSchedulerEnabled: paperScheduler?.running ?? false,
    };
    response.json(payload);
  });
  return router;
}
