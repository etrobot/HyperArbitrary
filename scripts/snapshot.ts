import { config } from '../backend/src/config.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { MarketRepository } from '../backend/src/repositories/markets.js';
import { HyperliquidClient } from '../backend/src/services/hyperliquid.js';
import { MarketDataService } from '../backend/src/services/marketData.js';

const database = new DatabaseClient(config.databasePath);
try {
  const markets = new MarketRepository(database);
  const service = new MarketDataService(new HyperliquidClient(config.hyperliquidInfoUrl), markets, 0, config.ranking);
  const snapshot = await service.rankings(true);
  console.log(JSON.stringify({ capturedAt: snapshot.capturedAt, universeCount: snapshot.universeCount, eligibleCount: snapshot.eligibleCount }, null, 2));
} finally {
  database.close();
}
