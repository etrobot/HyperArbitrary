import {
  BAR_MS,
  DAY_MS,
  HOUR_MS,
  HYPERLIQUID_DAILY_CANDLE_INTERVAL,
} from '../../../shared/constants.js';
import type { CandleBar, FundingBar } from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';
import type { HyperliquidClient } from './hyperliquid.js';

function number(value: unknown): number | null {
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

/** 将官方 candleSnapshot 的短字段解析为统一 OHLCV；坏 bar 直接丢弃。 */
export function parseCandle(symbol: string, raw: unknown): CandleBar | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const timestamp = number(row.t);
  const closeTimestamp = number(row.T);
  const open = number(row.o);
  const high = number(row.h);
  const low = number(row.l);
  const close = number(row.c);
  const volume = number(row.v);
  if ([timestamp, closeTimestamp, open, high, low, close, volume].some((v) => v === null)) return null;
  if (timestamp! < 0 || closeTimestamp! <= timestamp! || open! <= 0 || high! <= 0 || low! <= 0 || close! <= 0 || volume! < 0) return null;
  if (high! < Math.max(open!, close!, low!) || low! > Math.min(open!, close!, high!)) return null;
  return {
    symbol,
    timestamp: timestamp!,
    closeTimestamp: closeTimestamp!,
    open: open!,
    high: high!,
    low: low!,
    close: close!,
    volume: volume!,
    estimatedNotionalVolume: volume! * ((high! + low! + close!) / 3),
  };
}

/** 日 K 必须严格对齐 UTC 自然日，避免非日线数据进入每日市场池。 */
export function parseDailyCandle(symbol: string, raw: unknown): CandleBar | null {
  const bar = parseCandle(symbol, raw);
  if (!bar) return null;
  if (bar.timestamp % DAY_MS !== 0) return null;
  if (bar.closeTimestamp !== bar.timestamp + DAY_MS - 1) return null;
  return bar;
}

export function parseFunding(symbol: string, raw: unknown): FundingBar | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const timestamp = number(row.time ?? row.timestamp);
  const fundingRate = number(row.fundingRate ?? row.funding);
  if (timestamp === null || fundingRate === null || timestamp < 0) return null;
  // Hyperliquid fundingHistory timestamps can carry a few milliseconds of
  // transport/serialization jitter. Funding is an hourly observation and is
  // joined to the candle clock, so store the UTC hour bucket explicitly.
  return { symbol, timestamp: Math.floor(timestamp / HOUR_MS) * HOUR_MS, fundingRate };
}

export class MarketHistoryRepository {
  constructor(private readonly database: DatabaseClient) {}

  private dailyFetchCoverageKey(symbol: string): string {
    return `daily_candle_fetch_coverage_v1:${symbol}`;
  }

  /**
   * 是否已经成功向远端查询过整个日 K 区间。除了实际 candle，持久化“已查但无数据”的
   * 覆盖也很重要：新上市/已下架市场不应在每次任务启动时重复拉取同一空窗口。
   */
  hasDailyFetchCoverage(symbol: string, startTime: number, endTime: number): boolean {
    const row = this.database.db.prepare('SELECT value FROM schema_meta WHERE key = ?')
      .get(this.dailyFetchCoverageKey(symbol)) as { value?: string } | undefined;
    if (!row?.value) return false;
    try {
      const intervals = JSON.parse(row.value) as Array<[number, number]>;
      return intervals.some(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && start <= startTime && end >= endTime);
    } catch {
      return false;
    }
  }

  /** 记录一次成功的日 K 远端查询区间，并合并相邻覆盖。 */
  recordDailyFetchCoverage(symbol: string, startTime: number, endTime: number): void {
    const alignedStart = Math.max(0, Math.floor(startTime / DAY_MS) * DAY_MS);
    const alignedEnd = Math.max(alignedStart, Math.floor(endTime / DAY_MS) * DAY_MS);
    if (alignedEnd <= alignedStart) return;
    const key = this.dailyFetchCoverageKey(symbol);
    const row = this.database.db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key) as { value?: string } | undefined;
    let intervals: Array<[number, number]> = [];
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value) as Array<[number, number]>;
        intervals = parsed.filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start);
      } catch {
        intervals = [];
      }
    }
    intervals.push([alignedStart, alignedEnd]);
    intervals.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const interval of intervals) {
      const previous = merged.at(-1);
      if (previous && interval[0] <= previous[1]) previous[1] = Math.max(previous[1], interval[1]);
      else merged.push([...interval]);
    }
    this.database.db.prepare(`
      INSERT INTO schema_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, JSON.stringify(merged));
  }

  saveCandles(rows: CandleBar[]): number {
    if (!rows.length) return 0;
    const statement = this.database.db.prepare(`
      INSERT INTO candles
        (symbol, timestamp, close_timestamp, open, high, low, close,
         volume, estimated_notional_volume)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, timestamp) DO UPDATE SET
        close_timestamp = excluded.close_timestamp, open = excluded.open,
        high = excluded.high, low = excluded.low, close = excluded.close,
        volume = excluded.volume, estimated_notional_volume = excluded.estimated_notional_volume
    `);
    return this.database.transaction(() => {
      for (const row of rows) statement.run(row.symbol, row.timestamp, row.closeTimestamp, row.open, row.high, row.low, row.close, row.volume, row.estimatedNotionalVolume);
      return rows.length;
    });
  }

  saveDailyCandles(rows: CandleBar[]): number {
    if (!rows.length) return 0;
    const statement = this.database.db.prepare(`
      INSERT INTO daily_candles
        (symbol, timestamp, close_timestamp, open, high, low, close, volume,
         estimated_notional_volume)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, timestamp) DO UPDATE SET
        close_timestamp = excluded.close_timestamp,
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        estimated_notional_volume = excluded.estimated_notional_volume
    `);
    return this.database.transaction(() => {
      for (const row of rows) {
        statement.run(
          row.symbol,
          row.timestamp,
          row.closeTimestamp,
          row.open,
          row.high,
          row.low,
          row.close,
          row.volume,
          row.estimatedNotionalVolume,
        );
      }
      return rows.length;
    });
  }

  saveFunding(rows: FundingBar[]): number {
    if (!rows.length) return 0;
    // API 时间可能带有几十毫秒的传输抖动；写入前统一到 UTC 小时桶。
    const buckets = new Map<string, { symbol: string; timestamp: number; sum: number; count: number }>();
    for (const row of rows) {
      const timestamp = Math.floor(row.timestamp / HOUR_MS) * HOUR_MS;
      const key = `${row.symbol}\u0000${timestamp}`;
      const bucket = buckets.get(key);
      if (bucket) { bucket.sum += row.fundingRate; bucket.count += 1; }
      else buckets.set(key, { symbol: row.symbol, timestamp, sum: row.fundingRate, count: 1 });
    }
    const normalizedRows = [...buckets.values()].map((bucket) => ({ symbol: bucket.symbol, timestamp: bucket.timestamp, fundingRate: bucket.sum / bucket.count }));
    const statement = this.database.db.prepare(`
      INSERT INTO funding_rates (symbol, timestamp, funding_rate) VALUES (?, ?, ?)
      ON CONFLICT(symbol, timestamp) DO UPDATE SET funding_rate = excluded.funding_rate
    `);
    return this.database.transaction(() => {
      for (const row of normalizedRows) statement.run(row.symbol, row.timestamp, row.fundingRate);
      return normalizedRows.length;
    });
  }

  candles(symbols: string[], startTime: number, endTime: number): CandleBar[] {
    if (!symbols.length) return [];
    const placeholders = symbols.map(() => '?').join(',');
    return this.database.db.prepare(`
      SELECT symbol, timestamp, close_timestamp AS closeTimestamp, open, high, low, close,
             volume, estimated_notional_volume AS estimatedNotionalVolume
      FROM candles WHERE symbol IN (${placeholders}) AND timestamp >= ? AND timestamp < ?
      ORDER BY timestamp ASC, symbol ASC
    `).all(...symbols, startTime, endTime) as unknown as CandleBar[];
  }

  dailyCandles(symbols: string[], startTime: number, endTime: number): CandleBar[] {
    if (!symbols.length) return [];
    const placeholders = symbols.map(() => '?').join(',');
    return this.database.db.prepare(`
      SELECT symbol, timestamp, close_timestamp AS closeTimestamp, open, high, low, close,
             volume, estimated_notional_volume AS estimatedNotionalVolume
      FROM daily_candles
      WHERE symbol IN (${placeholders}) AND timestamp >= ? AND timestamp < ?
      ORDER BY timestamp ASC, symbol ASC
    `).all(...symbols, startTime, endTime) as unknown as CandleBar[];
  }

  /**
   * 用决策时点前一个完整 UTC 日的 1d K 线估算成交额。日 K 独立落表，
   * 不与 5m 研究数据或 API 的滚动 dayNtlVlm 混用。
   */
  dailyCandleNotional(asOf: number, limit = 50): Array<{ symbol: string; estimatedNotional: number; timestamp: number }> {
    const decisionDayStart = Math.floor(asOf / DAY_MS) * DAY_MS;
    const targetTimestamp = decisionDayStart - DAY_MS;
    if (targetTimestamp < 0) return [];
    return this.dailyCandleNotionalOnDay(targetTimestamp, asOf, limit);
  }

  /** 指定 UTC 日起点的日 K 成交额排行（要求该日已在 asOf 前收盘）。 */
  dailyCandleNotionalOnDay(dayTimestamp: number, asOf: number, limit = 50): Array<{ symbol: string; estimatedNotional: number; timestamp: number }> {
    if (dayTimestamp < 0) return [];
    return this.database.db.prepare(`
      SELECT symbol, estimated_notional_volume AS estimatedNotional, timestamp
      FROM daily_candles
      WHERE timestamp = ? AND close_timestamp < ?
      ORDER BY estimatedNotional DESC, symbol ASC
      LIMIT ?
    `).all(dayTimestamp, asOf, Math.max(1, Math.trunc(limit))) as unknown as Array<{ symbol: string; estimatedNotional: number; timestamp: number }>;
  }

  /**
   * 最近一个在 asOf 前已收盘、且至少有 minSymbols 个合约的完整 UTC 日。
   * 用于结束日落在「今天尚未收盘」时回退到最近可用市场池日。
   */
  latestCompleteDailyUniverseDay(asOf: number, minSymbols = 3): number | null {
    const decisionDayStart = Math.floor(asOf / DAY_MS) * DAY_MS;
    const row = this.database.db.prepare(`
      SELECT timestamp, COUNT(*) AS n
      FROM daily_candles
      WHERE timestamp < ? AND close_timestamp < ?
      GROUP BY timestamp
      HAVING n >= ?
      ORDER BY timestamp DESC
      LIMIT 1
    `).get(decisionDayStart, asOf, Math.max(1, Math.trunc(minSymbols))) as { timestamp?: number } | undefined;
    return typeof row?.timestamp === 'number' ? row.timestamp : null;
  }

  /** 只统计决策日前已经出现过完整日 K 的市场，避免未来上市市场污染覆盖率。 */
  knownDailySymbolsAtOrBefore(asOf: number): string[] {
    const decisionDayStart = Math.floor(asOf / DAY_MS) * DAY_MS;
    const rows = this.database.db.prepare(`
      SELECT DISTINCT symbol FROM daily_candles
      WHERE timestamp < ? AND close_timestamp < ?
      ORDER BY symbol ASC
    `).all(decisionDayStart, asOf) as Array<{ symbol?: string }>;
    return rows.map((row) => row.symbol).filter((symbol): symbol is string => typeof symbol === 'string' && symbol.length > 0);
  }

  /** 只返回在 as-of 前确实出现过 candle 的市场，避免把未来上市市场计入覆盖率。 */
  knownSymbolsAtOrBefore(asOf: number): string[] {
    const rows = this.database.db.prepare(`
      SELECT DISTINCT symbol FROM candles
      WHERE timestamp < ? AND close_timestamp <= ?
      ORDER BY symbol ASC
    `).all(asOf, asOf) as Array<{ symbol?: string }>;
    return rows.map((row) => row.symbol).filter((symbol): symbol is string => typeof symbol === 'string' && symbol.length > 0);
  }

  funding(symbol: string, startTime: number, endTime: number): FundingBar[] {
    const rows = this.database.db.prepare(`
      SELECT symbol, timestamp, funding_rate AS fundingRate
      FROM funding_rates WHERE symbol = ? AND timestamp >= ? AND timestamp < ? ORDER BY timestamp ASC
    `).all(symbol, startTime, endTime) as unknown as FundingBar[];
    return rows.map((row) => ({ symbol: row.symbol, timestamp: row.timestamp, fundingRate: row.fundingRate }));
}

  countCandles(symbol: string, startTime: number, endTime: number): number {
    const row = this.database.db.prepare(
      'SELECT COUNT(*) AS count FROM candles WHERE symbol = ? AND timestamp >= ? AND timestamp < ?',
    ).get(symbol, startTime, endTime) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countDailyCandles(symbol: string, startTime: number, endTime: number): number {
    const row = this.database.db.prepare(
      'SELECT COUNT(*) AS count FROM daily_candles WHERE symbol = ? AND timestamp >= ? AND timestamp < ?',
    ).get(symbol, startTime, endTime) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countFunding(symbol: string, startTime: number, endTime: number): number {
    const row = this.database.db.prepare(
      'SELECT COUNT(*) AS count FROM funding_rates WHERE symbol = ? AND timestamp >= ? AND timestamp < ?',
    ).get(symbol, startTime, endTime) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  latestCandleTimestamp(symbol: string): number | null {
    const row = this.database.db.prepare('SELECT MAX(timestamp) AS t FROM candles WHERE symbol = ?').get(symbol) as { t: number | null } | undefined;
    return row?.t ?? null;
  }

  latestDailyCandleTimestamp(symbol: string): number | null {
    const row = this.database.db.prepare('SELECT MAX(timestamp) AS t FROM daily_candles WHERE symbol = ?').get(symbol) as { t: number | null } | undefined;
    return row?.t ?? null;
  }

  latestFundingTimestamp(symbol: string): number | null {
    const row = this.database.db.prepare('SELECT MAX(timestamp) AS t FROM funding_rates WHERE symbol = ?').get(symbol) as { t: number | null } | undefined;
    return row?.t === null || row?.t === undefined ? null : Math.floor(row.t / HOUR_MS) * HOUR_MS;
  }

}

/** 向历史方向分页，重复执行只做 upsert，不生成重复 bar。 */
export async function backfillCandles(
  client: HyperliquidClient,
  repository: MarketHistoryRepository,
  symbol: string,
  startTime: number,
  endTime: number,
): Promise<number> {
  const requestStart = Math.max(startTime, 0);
  if (requestStart >= endTime) return 0;
  // candleSnapshot 不是可向历史翻页的接口；官方只暴露全局最近 5000 根。
  const raw = await client.candleSnapshot(symbol, requestStart, endTime);
  const rows = raw
    .map((item) => parseCandle(symbol, item))
    .filter((item): item is CandleBar => item !== null
      && item.timestamp >= requestStart
      && item.timestamp < endTime
      && item.closeTimestamp <= Date.now());
  return repository.saveCandles(rows);
}

/** 独立回补 UTC 日 K；只保存请求截止前已经完整收盘的自然日。 */
export async function backfillDailyCandles(
  client: HyperliquidClient,
  repository: MarketHistoryRepository,
  symbol: string,
  startTime: number,
  endTime: number,
): Promise<number> {
  const requestStart = Math.max(0, Math.floor(startTime / DAY_MS) * DAY_MS);
  if (requestStart >= endTime) return 0;
  const raw = await client.candleSnapshot(symbol, requestStart, endTime, HYPERLIQUID_DAILY_CANDLE_INTERVAL);
  const rows = raw
    .map((item) => parseDailyCandle(symbol, item))
    .filter((item): item is CandleBar =>
      item !== null
      && item.timestamp >= requestStart
      && item.timestamp < endTime
      && item.closeTimestamp < endTime
      && item.closeTimestamp <= Date.now());
  return repository.saveDailyCandles(rows);
}

export async function backfillFunding(
  client: HyperliquidClient,
  repository: MarketHistoryRepository,
  symbol: string,
  startTime: number,
  endTime: number,
): Promise<number> {
  let cursor = Math.max(startTime, 0);
  let total = 0;
  while (cursor < endTime) {
    const raw = await client.fundingHistory(symbol, cursor, endTime);
    const rows = raw
      .map((item) => parseFunding(symbol, item))
      .filter((item): item is FundingBar => item !== null && item.timestamp >= cursor && item.timestamp < endTime);
    total += repository.saveFunding(rows);
    if (raw.length < 500) break;
    const latest = rows.reduce((value, row) => Math.max(value, row.timestamp), cursor - 1);
    const next = latest + 1;
    if (next <= cursor) break;
    cursor = next;
  }
  return total;
}

export const BAR = BAR_MS;
export const HOUR = HOUR_MS;

// ---------------------------------------------------------------------------
// 并发 + 增量回补
// ---------------------------------------------------------------------------

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_REQUEST_GAP_MS = 150;
const MAX_ATTEMPTS = 4;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface IngestOptions {
  /** 回补窗口起点（毫秒时间戳，会被增量逻辑进一步向后收窄）。 */
  startTime: number;
  /** 窗口终点，默认当前时间。 */
  endTime?: number;
  /** 同时回补的最大合约数，默认 3。 */
  concurrency?: number;
  /** 两次请求之间的最小间隔（毫秒），默认 150。 */
  requestGapMs?: number;
  /** 最新数据足够新时，要求窗口内至少有多少行才可跳过；默认要求整个窗口的 5m bar 数。 */
  minimumBars?: number;
  /** 是否回补 candle；默认 true。研究选池阶段可关闭 funding 或 candle 的一侧。 */
  includeCandles?: boolean;
  /** 是否回补独立 1d candle；默认 false，由每日市场池或完整回补显式开启。 */
  includeDailyCandles?: boolean;
  /** 是否回补 funding；默认 true。纯研究/市场池构建无需为全部标的下载 funding。 */
  includeFunding?: boolean;
  /** 每完成一个 symbol 后回调，供编排任务持久化细粒度进度。 */
  onSymbolCompleted?: (result: IngestSymbolResult, completed: number, total: number) => void;
}

export interface IngestSymbolResult {
  symbol: string;
  candles: number;
  dailyCandles: number;
  funding: number;
  /** true 表示本次至少发起过一个远端行情请求；false 表示完全命中本地缓存。 */
  fetched: boolean;
  error?: string;
}

export interface IngestSummary {
  requested: number;
  completed: number;
  failed: number;
  candlesSaved: number;
  dailyCandlesSaved: number;
  fundingSaved: number;
  results: IngestSymbolResult[];
}

/** 带退避的请求重试，容忍网络抖动与 Hyperliquid 临时限流。 */
export class HistoryIngestService {
  constructor(
    private readonly client: HyperliquidClient,
    private readonly repository: MarketHistoryRepository,
  ) {}

  private async withRetry<T>(task: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      try {
        return await task();
      } catch (error) {
        lastError = error;
        if (attempt < MAX_ATTEMPTS - 1) await delay(300 * 2 ** attempt);
      }
    }
    throw lastError;
  }

  /** 返回 null 表示该起止窗口已覆盖，无需请求；否则返回真正的拉取起点。 */
  private candleStart(symbol: string, startTime: number, endTime: number, options: IngestOptions): number | null {
    const latest = this.repository.latestCandleTimestamp(symbol);
    if (latest === null) return startTime;
    const availableBars = this.repository.countCandles(symbol, startTime, endTime);
    const minimumBars = options.minimumBars ?? Math.max(1, Math.ceil((endTime - startTime) / BAR_MS));
    const enoughBars = availableBars >= minimumBars;
    if (latest >= endTime - 2 * BAR_MS && enoughBars) return null;
    // tip 略旧但窗口已够：只从最新 bar 之后增量追；否则（缺口/扩窗）从请求起点重拉。
    if (enoughBars) return Math.max(startTime, latest + BAR_MS);
    return startTime;
  }

  private dailyCandleStart(symbol: string, startTime: number, endTime: number): number | null {
    const alignedStart = Math.max(0, Math.floor(startTime / DAY_MS) * DAY_MS);
    const endDayStart = Math.floor(endTime / DAY_MS) * DAY_MS;
    const expectedBars = Math.max(0, Math.trunc((endDayStart - alignedStart) / DAY_MS));
    if (expectedBars === 0) return null;
    if (this.repository.hasDailyFetchCoverage(symbol, alignedStart, endDayStart)) return null;
    const latest = this.repository.latestDailyCandleTimestamp(symbol);
    if (latest === null) return alignedStart;
    const availableBars = this.repository.countDailyCandles(symbol, alignedStart, endDayStart);
    const enoughBars = availableBars >= expectedBars;
    const latestExpected = endDayStart - DAY_MS;
    if (latestExpected < alignedStart) return null;
    if (latest >= latestExpected && enoughBars) return null;
    // tip 已到最近完整日但早期窗口不足：整段重拉；仅 tip 落后则按日增量。
    if (latest >= latestExpected) return alignedStart;
    return Math.max(alignedStart, latest + DAY_MS);
  }

  private fundingStart(symbol: string, startTime: number, endTime: number): number | null {
    const latest = this.repository.latestFundingTimestamp(symbol);
    if (latest === null) return startTime;
    const availableBars = this.repository.countFunding(symbol, startTime, endTime);
    const minimumBars = Math.max(1, Math.ceil((endTime - startTime) / HOUR_MS));
    const enoughBars = availableBars >= minimumBars;
    if (latest >= endTime - 2 * HOUR_MS && enoughBars) return null;
    if (enoughBars) return Math.max(startTime, latest + HOUR_MS);
    return startTime;
  }

  /** 并发回补一组合约的 candles 与 funding；单个合约失败不影响其余。 */
  async backfillSymbols(symbols: string[], options: IngestOptions): Promise<IngestSummary> {
    const endTime = options.endTime ?? Date.now();
    const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
    const requestGapMs = Math.max(0, options.requestGapMs ?? DEFAULT_REQUEST_GAP_MS);
    const results: IngestSymbolResult[] = [];
    let cursor = 0;
    let completedCount = 0;

    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= symbols.length) return;
        const symbol = symbols[index];
        if (symbol === undefined) return;
        const result: IngestSymbolResult = { symbol, candles: 0, dailyCandles: 0, funding: 0, fetched: false };
        results[index] = result;
        try {
          if (options.includeCandles !== false) {
            const candleStart = this.candleStart(symbol, options.startTime, endTime, options);
            if (candleStart !== null) {
              result.fetched = true;
              result.candles = await this.withRetry(() =>
                backfillCandles(this.client, this.repository, symbol, candleStart, endTime));
            }
          }
          if (options.includeDailyCandles === true) {
            const dailyStart = this.dailyCandleStart(symbol, options.startTime, endTime);
            if (dailyStart !== null) {
              result.fetched = true;
              result.dailyCandles = await this.withRetry(() =>
                backfillDailyCandles(this.client, this.repository, symbol, dailyStart, endTime));
              // HTTP 成功即记录查询覆盖，即使该窗口因上市/下架边界返回 0 行。
              this.repository.recordDailyFetchCoverage(symbol, dailyStart, endTime);
            }
          }
          if (options.includeFunding !== false) {
            const fundingStart = this.fundingStart(symbol, options.startTime, endTime);
            if (fundingStart !== null) {
              result.fetched = true;
              result.funding = await this.withRetry(() =>
                backfillFunding(this.client, this.repository, symbol, fundingStart, endTime));
            }
          }
        } catch (error) {
          result.error = error instanceof Error ? error.message : String(error);
        }
        completedCount += 1;
        options.onSymbolCompleted?.(result, completedCount, symbols.length);
        // 缓存命中不占用远端限流预算，也不应为每个 symbol 白等 150ms。
        if (result.fetched && requestGapMs) await delay(requestGapMs);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, symbols.length) }, () => worker()));

    const completed = results.filter((result) => !result.error);
    return {
      requested: symbols.length,
      completed: completed.length,
      failed: results.filter((result) => result.error).length,
      candlesSaved: completed.reduce((sum, result) => sum + result.candles, 0),
      dailyCandlesSaved: completed.reduce((sum, result) => sum + result.dailyCandles, 0),
      fundingSaved: completed.reduce((sum, result) => sum + result.funding, 0),
      results,
    };
  }
}
