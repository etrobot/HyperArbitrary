import {
  DAY_MS,
  DEFAULT_STOCK_BACKFILL_DAYS,
  OFFHOURS_SYMBOL_MAP,
  TOTAL_HISTORY_DAYS,
  US_REGULAR_CLOSE_ET,
} from '../../../shared/constants.js';
import type { CandleBar, OffHoursConfig, OffHoursOptimizationRequest, OffHoursRunRequest, StockDailyBar } from '../../../shared/types.js';
import { buildOffHoursWindows, tradeDateTimeUtc } from './calendar.js';
import type { OffHoursSymbolInput } from './engine.js';
import type { HistoryIngestService, MarketHistoryRepository } from '../services/klineIngest.js';
import type { StockDailyRepository, StockQuoteService } from '../services/stockQuotes.js';

export interface OffHoursPreparedData {
  symbols: string[];
  windows: ReturnType<typeof buildOffHoursWindows>;
  tradingDates: string[];
  symbolInputs: OffHoursSymbolInput[];
  warnings: string[];
  startTime: number;
  endTime: number;
}

export interface OffHoursDataDependencies {
  history: MarketHistoryRepository;
  ingest: HistoryIngestService;
  stockQuotes: StockQuoteService;
  stockDaily: StockDailyRepository;
}

function tickerOf(symbol: string): string {
  return symbol.includes(':') ? symbol.slice(symbol.indexOf(':') + 1) : symbol;
}

function resolveSymbols(requested: string[] | undefined): { symbols: string[]; rejected: string[] } {
  const candidates = requested?.length ? requested : Object.keys(OFFHOURS_SYMBOL_MAP);
  const symbols: string[] = [];
  const rejected: string[] = [];
  for (const raw of candidates) {
    const value = raw.trim();
    if (!value) continue;
    const normalized = value in OFFHOURS_SYMBOL_MAP ? value : `xyz:${tickerOf(value).toUpperCase()}`;
    if (normalized in OFFHOURS_SYMBOL_MAP) {
      if (!symbols.includes(normalized)) symbols.push(normalized);
    } else if (!rejected.includes(value)) rejected.push(value);
  }
  return { symbols, rejected };
}

function consensusDates(perTicker: Array<{ dates: string[] }>, startTime: number, endTime: number): string[] {
  const counts = new Map<string, number>();
  for (const entry of perTicker) for (const date of new Set(entry.dates)) counts.set(date, (counts.get(date) ?? 0) + 1);
  const quorum = Math.max(1, Math.ceil(perTicker.length / 2));
  return [...counts.entries()]
    .filter(([, count]) => count >= quorum)
    .map(([date]) => date)
    .filter((date) => {
      const closeAt = tradeDateTimeUtc(date, US_REGULAR_CLOSE_ET);
      return closeAt >= startTime && closeAt <= endTime;
    })
    .sort();
}

export async function prepareOffHoursData(
  deps: OffHoursDataDependencies,
  request: OffHoursRunRequest | OffHoursOptimizationRequest,
  config: OffHoursConfig,
  options?: { now?: number; onStage?: (stage: 'stock_backfill' | 'candle_backfill' | 'preparing', progress: number) => void; shouldAbort?: () => void },
): Promise<OffHoursPreparedData> {
  const { symbols, rejected } = resolveSymbols(request.symbols);
  const warnings: string[] = [];
  if (rejected.length) warnings.push(`不在休市偏离标的表内，已忽略：${rejected.join(', ')}`);
  if (!symbols.length) throw new Error('没有可用的休市偏离标的');
  const days = Math.max(2, Math.min(90, Math.trunc(request.days ?? TOTAL_HISTORY_DAYS)));
  const endTime = options?.now ?? Date.now();
  const startTime = endTime - days * DAY_MS;
  const shouldBackfill = request.backfill !== false;
  const entries = symbols.map((symbol) => ({ symbol, ticker: tickerOf(symbol), quoteCode: OFFHOURS_SYMBOL_MAP[symbol]! }));

  options?.onStage?.('stock_backfill', 0.05);
  if (shouldBackfill) {
    const stale = entries.filter((entry) => !deps.stockQuotes.hasFreshCoverage(entry.ticker, endTime, days));
    if (stale.length) {
      const results = await deps.stockQuotes.backfill(
        stale.map((entry) => ({ ticker: entry.ticker, quoteCode: entry.quoteCode })),
        DEFAULT_STOCK_BACKFILL_DAYS,
        endTime,
      );
      for (const result of results) if (result.error) warnings.push(`${result.ticker} 正股日 K 回补失败：${result.error}`);
    }
  }
  options?.shouldAbort?.();

  options?.onStage?.('candle_backfill', 0.3);
  if (shouldBackfill) {
    const summary = await deps.ingest.backfillSymbols(symbols, {
      startTime,
      endTime,
      includeCandles: true,
      includeDailyCandles: false,
      includeFunding: true,
    });
    for (const result of summary.results) if (result?.error) warnings.push(`${result.symbol} 行情回补失败：${result.error}`);
  }
  options?.shouldAbort?.();

  options?.onStage?.('preparing', 0.6);
  const startDate = new Date(startTime - 5 * DAY_MS).toISOString().slice(0, 10);
  const endDate = new Date(endTime + DAY_MS).toISOString().slice(0, 10);
  const stockRows = new Map<string, StockDailyBar[]>();
  for (const entry of entries) stockRows.set(entry.ticker, deps.stockDaily.range(entry.ticker, startDate, endDate));
  const tradingDates = consensusDates(
    entries.map((entry) => ({ dates: (stockRows.get(entry.ticker) ?? []).map((row) => row.tradeDate) })),
    startTime,
    endTime,
  );
  const windows = buildOffHoursWindows(tradingDates, { startEt: config.windowStartEt, endEt: config.windowEndEt });
  const barsBySymbol = new Map<string, CandleBar[]>();
  for (const bar of deps.history.candles(symbols, startTime - DAY_MS, endTime)) {
    const rows = barsBySymbol.get(bar.symbol);
    if (rows) rows.push(bar); else barsBySymbol.set(bar.symbol, [bar]);
  }
  const symbolInputs: OffHoursSymbolInput[] = entries.map((entry) => ({
    symbol: entry.symbol,
    ticker: entry.ticker,
    bars: barsBySymbol.get(entry.symbol) ?? [],
    stockByDate: new Map((stockRows.get(entry.ticker) ?? []).map((row) => [row.tradeDate, row])),
    fundingByHour: new Map(deps.history.funding(entry.symbol, startTime - DAY_MS, endTime).map((row) => [row.timestamp, row.fundingRate])),
  }));
  for (const symbolInput of symbolInputs) {
    if (!symbolInput.bars.length) warnings.push(`${symbolInput.symbol} 本地没有 5m 行情，全部休市段将被排除`);
    if (!symbolInput.stockByDate.size) warnings.push(`${symbolInput.ticker} 本地没有正股日 K，全部休市段将被排除`);
  }
  return { symbols, windows, tradingDates, symbolInputs, warnings, startTime, endTime };
}
