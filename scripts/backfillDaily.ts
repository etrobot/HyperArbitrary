/**
 * 独立日 K 回补。
 *
 * 用法：
 *   npm run backfill:daily
 *   npm run backfill:daily -- --days 365
 *   npm run backfill:daily -- BTC ETH --days 90
 */
import { config } from '../backend/src/config.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { MarketRepository } from '../backend/src/repositories/markets.js';
import { HyperliquidClient } from '../backend/src/services/hyperliquid.js';
import { HistoryIngestService, MarketHistoryRepository } from '../backend/src/services/klineIngest.js';
import { MarketDataService } from '../backend/src/services/marketData.js';
import { DAY_MS, DEFAULT_BACKFILL_DAYS } from '../shared/constants.js';

function parseArgs(raw: string[]): { symbols: string[]; days: number } {
  const symbols: string[] = [];
  let days = DEFAULT_BACKFILL_DAYS;
  for (let index = 0; index < raw.length; index += 1) {
    const arg = raw[index];
    if (!arg) continue;
    const equals = /^--days=(\d+)$/.exec(arg);
    if (equals) { days = Number(equals[1]); continue; }
    if (arg === '--days') {
      const next = raw[index + 1];
      if (next !== undefined) { days = Number(next); index += 1; }
      continue;
    }
    symbols.push(arg);
  }
  if (!Number.isFinite(days) || days < 1) throw new Error('--days 必须是正整数');
  return { symbols: [...new Set(symbols)], days: Math.trunc(days) };
}

const { symbols: explicitSymbols, days } = parseArgs(process.argv.slice(2).filter(Boolean));
const endTime = Date.now();
const startTime = endTime - days * DAY_MS;
const database = new DatabaseClient(config.databasePath);

try {
  const client = new HyperliquidClient(config.hyperliquidInfoUrl);
  const markets = new MarketRepository(database);
  const history = new MarketHistoryRepository(database);
  const ingest = new HistoryIngestService(client, history);

  let symbols = explicitSymbols;
  if (!symbols.length) {
    await new MarketDataService(client, markets, 0).rankings(true);
    symbols = markets.allKnownSymbols();
  }
  if (!symbols.length) throw new Error('没有可回补日 K 的市场');

  console.log(`回补独立日 K：${symbols.length} 个市场，窗口 ${days} 天`);
  const summary = await ingest.backfillSymbols(symbols, {
    startTime,
    endTime,
    includeCandles: false,
    includeDailyCandles: true,
    includeFunding: false,
  });
  for (const result of summary.results.filter((item) => item.error)) {
    console.error(`${result.symbol}: ${result.error}`);
  }
  console.log(`完成：dailyCandles=${summary.dailyCandlesSaved}, failed=${summary.failed}/${summary.requested}`);
} finally {
  database.close();
}
