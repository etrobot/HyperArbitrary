/**
 * 正股日 K 回补（腾讯美股接口），供休市偏离研究使用。
 *
 * 用法：
 *   npm run backfill:stocks
 *   npm run backfill:stocks -- --days 320
 *   npm run backfill:stocks -- NVDA TSLA
 */
import { config } from '../backend/src/config.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { tickerOf } from '../backend/src/services/offHoursManager.js';
import { StockDailyRepository, StockQuoteClient, StockQuoteService } from '../backend/src/services/stockQuotes.js';
import { DEFAULT_STOCK_BACKFILL_DAYS, OFFHOURS_SYMBOL_MAP } from '../shared/constants.js';

function parseArgs(raw: string[]): { tickers: string[]; days: number } {
  const tickers: string[] = [];
  let days = DEFAULT_STOCK_BACKFILL_DAYS;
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
    tickers.push(tickerOf(arg).toUpperCase());
  }
  if (!Number.isFinite(days) || days < 2) throw new Error('--days 必须是不小于 2 的整数');
  return { tickers: [...new Set(tickers)], days: Math.trunc(days) };
}

const { tickers: explicitTickers, days } = parseArgs(process.argv.slice(2).filter(Boolean));
const database = new DatabaseClient(config.databasePath);

try {
  const repository = new StockDailyRepository(database);
  const service = new StockQuoteService(new StockQuoteClient(), repository);

  const all = Object.entries(OFFHOURS_SYMBOL_MAP).map(([symbol, quoteCode]) => ({ ticker: tickerOf(symbol), quoteCode }));
  const entries = explicitTickers.length
    ? all.filter((entry) => explicitTickers.includes(entry.ticker))
    : all;
  const unknown = explicitTickers.filter((ticker) => !all.some((entry) => entry.ticker === ticker));
  if (unknown.length) console.warn(`不在休市偏离标的表内，已忽略：${unknown.join(', ')}`);
  if (!entries.length) throw new Error('没有可回补的正股标的');

  console.log(`回补正股日 K：${entries.length} 个标的，最近 ${days} 根`);
  const results = await service.backfill(entries, days);
  for (const result of results.filter((item) => item.error)) {
    console.error(`${result.ticker}: ${result.error}`);
  }
  const saved = results.reduce((sum, item) => sum + item.saved, 0);
  const failed = results.filter((item) => item.error).length;
  const latest = results.map((item) => item.latestTradeDate).filter((value): value is string => value !== null).sort().at(-1) ?? '—';
  console.log(`完成：rows=${saved}, failed=${failed}/${results.length}, latestTradeDate=${latest}`);
} finally {
  database.close();
}
