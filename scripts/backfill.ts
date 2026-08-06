/**
 * 历史 K 线 / funding 回补。
 *
 * 用法：
 *   npm run backfill                  # 回补整个研究池（默认 210 天 = 180 研究 + 30 预热）
 *   npm run backfill -- BTC ETH       # 仅指定合约（默认 210 天）
 *   npm run backfill -- --days 90     # 整个研究池，90 天
 *   npm run backfill -- BTC ETH 90    # 指定合约，90 天
 *
 * 重复执行使用 upsert，不产生重复 bar；已有数据时只补齐缺失窗口。
 */
import { config } from '../backend/src/config.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { MarketRepository } from '../backend/src/repositories/markets.js';
import { HyperliquidClient } from '../backend/src/services/hyperliquid.js';
import { MarketDataService } from '../backend/src/services/marketData.js';
import {
  HistoryIngestService,
  MarketHistoryRepository,
} from '../backend/src/services/klineIngest.js';

function parseArgs(raw: string[]): { symbols: string[]; days: number; all: boolean } {
  const symbols: string[] = [];
  let days = 210;
  let all = false;
  for (let i = 0; i < raw.length; i += 1) {
    const arg = raw[i];
    if (arg === undefined) continue;
    if (arg === '--all' || arg === '-a') { all = true; continue; }
    const equals = /^--days=(\d+)$/.exec(arg);
    if (equals) { days = Number(equals[1]); continue; }
    if (arg === '--days') { const next = raw[++i]; days = next === undefined ? days : Number(next); continue; }
    const numeric = /^\d+$/.test(arg);
    // 末位不加 -- 前缀的数字视为天数，便于兼容 `npm run backfill -- BTC 90`。
    if (numeric && i === raw.length - 1 && symbols.length > 0) { days = Number(arg); continue; }
    symbols.push(arg);
  }
  if (!all && symbols.length === 0) all = true;
  return { symbols, days, all };
}

const { symbols: explicitSymbols, days, all } = parseArgs(process.argv.slice(2).filter(Boolean));
const endTime = Date.now();
const startTime = endTime - days * 24 * 60 * 60 * 1000;

const database = new DatabaseClient(config.databasePath);
try {
  const client = new HyperliquidClient(config.hyperliquidInfoUrl);
  const history = new MarketHistoryRepository(database);
  const ingest = new HistoryIngestService(client, history);

  let symbols = explicitSymbols;
  if (all && symbols.length === 0) {
    const markets = new MarketRepository(database);
    const service = new MarketDataService(client, markets, 0, config.ranking);
    const snapshot = await service.rankings(true);
    symbols = snapshot.rankings.map((item) => item.symbol);
    console.log(`成交额 Top ${snapshot.eligibleCount} 个合约（universe ${snapshot.universeCount}）`);
  }
  if (symbols.length === 0) {
    throw new Error('没有可回补的合约；请显式传入符号或先运行 npm run snapshot');
  }

  console.log(`回补 ${symbols.length} 个合约，窗口 ${days} 天`);
  const summary = await ingest.backfillSymbols(symbols, { startTime, endTime });
  for (const symbol of summary.results) {
    const detail = symbol.error
      ? `error=${symbol.error}`
      : `candles=${symbol.candles} funding=${symbol.funding}`;
    console.log(`${symbol.symbol}: ${detail}`);
  }
  console.log(`完成：candles=${summary.candlesSaved}, funding=${summary.fundingSaved}, failed=${summary.failed}/${summary.requested}`);
} finally {
  database.close();
}
