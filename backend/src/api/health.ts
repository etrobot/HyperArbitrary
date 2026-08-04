import { Router } from 'express';

import { APP_VERSION } from '../../../shared/constants.js';
import type { HealthPayload } from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';
import { SCHEMA_VERSION } from '../db/schema.js';
import type { MarketRepository } from '../repositories/markets.js';

export function createHealthRouter(
  database: DatabaseClient,
  markets: MarketRepository,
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
    };
    response.json(payload);
  });
  return router;
}
