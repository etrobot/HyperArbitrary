import cors from 'cors';
import express, { type Express } from 'express';

import { createHealthRouter } from './api/health.js';
import { createMarketsRouter } from './api/markets.js';
import { config } from './config.js';
import { DatabaseClient } from './db/client.js';
import { MarketRepository } from './repositories/markets.js';
import { HyperliquidClient } from './services/hyperliquid.js';
import { MarketDataService } from './services/marketData.js';

export interface AppServices {
  database: DatabaseClient;
  markets: MarketRepository;
  marketData: MarketDataService;
}

export function createServices(): AppServices {
  const database = new DatabaseClient(config.databasePath);
  const markets = new MarketRepository(database);
  return {
    database,
    markets,
    marketData: new MarketDataService(
      new HyperliquidClient(config.hyperliquidInfoUrl),
      markets,
      config.marketSnapshotTtlMs,
      config.ranking,
    ),
  };
}

export function createApp(services: AppServices): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors({ origin: ['http://127.0.0.1:5173', 'http://localhost:5173'] }));
  app.use(express.json({ limit: '128kb' }));
  app.use('/api/health', createHealthRouter(services.database, services.markets));
  app.use('/api/markets', createMarketsRouter(services.marketData));
  app.use('/api', (_request, response) => {
    response.status(404).json({ detail: 'API 路径不存在' });
  });
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    const message = error instanceof Error ? error.message : String(error);
    response.status(500).json({ detail: message || '服务器内部错误' });
  });
  return app;
}
