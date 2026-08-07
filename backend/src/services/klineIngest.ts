import {
  BAR_MS,
  BARS_PER_DAY,
  CANDLE_PAGE_LIMIT,
  HOUR_MS,
  HYPERLIQUID_CANDLE_INTERVAL,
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

  saveCandles(rows: CandleBar[]): number {
    if (!rows.length) return 0;
    const statement = this.database.db.prepare(`
      INSERT INTO candles
        (symbol, timestamp, close_timestamp, interval, open, high, low, close,
         volume, estimated_notional_volume)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, timestamp, interval) DO UPDATE SET
        close_timestamp = excluded.close_timestamp, open = excluded.open,
        high = excluded.high, low = excluded.low, close = excluded.close,
        volume = excluded.volume, estimated_notional_volume = excluded.estimated_notional_volume
    `);
    return this.database.transaction(() => {
      for (const row of rows) statement.run(row.symbol, row.timestamp, row.closeTimestamp, HYPERLIQUID_CANDLE_INTERVAL, row.open, row.high, row.low, row.close, row.volume, row.estimatedNotionalVolume);
      return rows.length;
    });
  }

  saveFunding(rows: FundingBar[]): number {
    if (!rows.length) return 0;
    // 旧数据可能带有几十毫秒的传输抖动；先统一到 UTC 小时桶，再写入，
    // 避免同一 funding 观测以两个原始 timestamp 落库。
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
      FROM candles WHERE interval = ? AND symbol IN (${placeholders}) AND timestamp >= ? AND timestamp < ?
      ORDER BY timestamp ASC, symbol ASC
    `).all(HYPERLIQUID_CANDLE_INTERVAL, ...symbols, startTime, endTime) as unknown as CandleBar[];
  }

  /**
   * 用已收盘 15m K 线重建 as-of 前 24 小时成交额。这个值明确是估算值，
   * 不与 API 的 dayNtlVlm 混用，也不会读取 decisionTime 之后的数据。
   */
  candleNotional24h(asOf: number, limit = 50): Array<{ symbol: string; estimatedNotional: number; barCount: number }> {
    return this.database.db.prepare(`
      SELECT symbol,
             SUM(estimated_notional_volume) AS estimatedNotional,
             COUNT(*) AS barCount
      FROM candles
      WHERE interval = ? AND timestamp >= ? AND timestamp < ? AND close_timestamp <= ?
      GROUP BY symbol
      -- There are exactly 96 possible 15m timestamps in this half-open
      -- window. The primary key prevents duplicates, so COUNT(*) = 96 is a
      -- strict completeness check and rejects gaps/late listings.
      HAVING COUNT(*) = ?
      ORDER BY estimatedNotional DESC, symbol ASC
      LIMIT ?
    `).all(HYPERLIQUID_CANDLE_INTERVAL, asOf - 24 * HOUR_MS, asOf, asOf, BARS_PER_DAY, Math.max(1, Math.trunc(limit))) as unknown as Array<{ symbol: string; estimatedNotional: number; barCount: number }>;
  }

  /** 只返回在 as-of 前确实出现过 candle 的市场，避免把未来上市市场计入覆盖率。 */
  knownSymbolsAtOrBefore(asOf: number): string[] {
    const rows = this.database.db.prepare(`
      SELECT DISTINCT symbol FROM candles
      WHERE interval = ? AND timestamp < ? AND close_timestamp <= ?
      ORDER BY symbol ASC
    `).all(HYPERLIQUID_CANDLE_INTERVAL, asOf, asOf) as Array<{ symbol?: string }>;
    return rows.map((row) => row.symbol).filter((symbol): symbol is string => typeof symbol === 'string' && symbol.length > 0);
  }

  funding(symbol: string, startTime: number, endTime: number): FundingBar[] {
    const rows = this.database.db.prepare(`
      SELECT symbol, timestamp, funding_rate AS fundingRate
      FROM funding_rates WHERE symbol = ? AND timestamp >= ? AND timestamp < ? ORDER BY timestamp ASC
    `).all(symbol, startTime, endTime) as unknown as FundingBar[];
    const buckets = new Map<number, { sum: number; count: number }>();
    for (const row of rows) {
      const timestamp = Math.floor(row.timestamp / HOUR_MS) * HOUR_MS;
      const bucket = buckets.get(timestamp);
      if (bucket) { bucket.sum += row.fundingRate; bucket.count += 1; }
      else buckets.set(timestamp, { sum: row.fundingRate, count: 1 });
    }
    return [...buckets.entries()]
      .sort(([left], [right]) => left - right)
      .map(([timestamp, bucket]) => ({ symbol, timestamp, fundingRate: bucket.sum / bucket.count }));
}

  countCandles(symbol: string, startTime: number, endTime: number): number {
    const row = this.database.db.prepare(
      'SELECT COUNT(*) AS count FROM candles WHERE interval = ? AND symbol = ? AND timestamp >= ? AND timestamp < ?',
    ).get(HYPERLIQUID_CANDLE_INTERVAL, symbol, startTime, endTime) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countFunding(symbol: string, startTime: number, endTime: number): number {
    const row = this.database.db.prepare(
      'SELECT COUNT(DISTINCT (timestamp / 3600000)) AS count FROM funding_rates WHERE symbol = ? AND timestamp >= ? AND timestamp < ?',
    ).get(symbol, startTime, endTime) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  latestCandleTimestamp(symbol: string): number | null {
    const row = this.database.db.prepare('SELECT MAX(timestamp) AS t FROM candles WHERE interval = ? AND symbol = ?').get(HYPERLIQUID_CANDLE_INTERVAL, symbol) as { t: number | null } | undefined;
    return row?.t ?? null;
  }

  earliestCandleTimestamp(symbol: string): number | null {
    const row = this.database.db.prepare('SELECT MIN(timestamp) AS t FROM candles WHERE interval = ? AND symbol = ?').get(HYPERLIQUID_CANDLE_INTERVAL, symbol) as { t: number | null } | undefined;
    return row?.t ?? null;
  }

  latestFundingTimestamp(symbol: string): number | null {
    const row = this.database.db.prepare('SELECT MAX(timestamp) AS t FROM funding_rates WHERE symbol = ?').get(symbol) as { t: number | null } | undefined;
    return row?.t === null || row?.t === undefined ? null : Math.floor(row.t / HOUR_MS) * HOUR_MS;
  }

  earliestFundingTimestamp(symbol: string): number | null {
    const row = this.database.db.prepare('SELECT MIN(timestamp) AS t FROM funding_rates WHERE symbol = ?').get(symbol) as { t: number | null } | undefined;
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
  let cursor = Math.max(startTime, 0);
  let total = 0;
  while (cursor < endTime) {
    const raw = await client.candleSnapshot(symbol, cursor, endTime);
    const rows = raw.map((item) => parseCandle(symbol, item)).filter((item): item is CandleBar => item !== null && item.closeTimestamp <= Date.now());
    total += repository.saveCandles(rows);
    if (raw.length < CANDLE_PAGE_LIMIT) break;
    const oldest = rows.reduce((value, row) => Math.min(value, row.timestamp), endTime);
    if (oldest <= cursor) break;
    endTime = oldest;
  }
  return total;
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
    const rows = raw.map((item) => parseFunding(symbol, item)).filter((item): item is FundingBar => item !== null);
    total += repository.saveFunding(rows);
    if (raw.length < CANDLE_PAGE_LIMIT) break;
    const oldest = rows.reduce((value, row) => Math.min(value, row.timestamp), endTime);
    if (oldest <= cursor) break;
    endTime = oldest;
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
  /** 最新数据足够新时，要求窗口内至少有多少行才可跳过；默认要求整个窗口的 15m bar 数。 */
  minimumBars?: number;
  /** 研究场景下允许较晚上市的 symbol 缺少上市前历史，不重复请求不可存在的数据。 */
  ignorePreListingHistory?: boolean;
  /** 是否回补 candle；默认 true。研究选池阶段可关闭 funding 或 candle 的一侧。 */
  includeCandles?: boolean;
  /** 是否回补 funding；默认 true。纯研究/市场池构建无需为全部标的下载 funding。 */
  includeFunding?: boolean;
  /** 每完成一个 symbol 后回调，供编排任务持久化细粒度进度。 */
  onSymbolCompleted?: (result: IngestSymbolResult, completed: number, total: number) => void;
}

export interface IngestSymbolResult {
  symbol: string;
  candles: number;
  funding: number;
  error?: string;
}

export interface IngestSummary {
  requested: number;
  completed: number;
  failed: number;
  candlesSaved: number;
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
    const earliest = this.repository.earliestCandleTimestamp(symbol);
    if (latest === null || earliest === null) return startTime;
    const availableBars = this.repository.countCandles(symbol, startTime, endTime);
    const minimumBars = options.minimumBars ?? Math.max(1, Math.ceil((endTime - startTime) / BAR_MS));
    const enoughBars = availableBars >= minimumBars;
    const preListing = options.ignorePreListingHistory === true && earliest > startTime;
    // 最新已收盘 bar 足够新且根数足够时不重复拉取；研究场景下，上市前不存在的
    // 历史也不应成为每次研究都重新请求的理由。
    if (latest >= endTime - 2 * BAR_MS && (enoughBars || preListing)) return null;
    // 否则从起点拉取到现有最新 bar，向前补齐缺口。
    return Math.min(startTime, latest);
  }

  private fundingStart(symbol: string, startTime: number, endTime: number, options: IngestOptions): number | null {
    const latest = this.repository.latestFundingTimestamp(symbol);
    const earliest = this.repository.earliestFundingTimestamp(symbol);
    if (latest === null || earliest === null) return startTime;
    const availableBars = this.repository.countFunding(symbol, startTime, endTime);
    const minimumBars = Math.max(1, Math.ceil((endTime - startTime) / HOUR_MS));
    const enoughBars = availableBars >= minimumBars;
    const preListing = options.ignorePreListingHistory === true && earliest > startTime;
    if (latest >= endTime - 2 * HOUR_MS && (enoughBars || preListing)) return null;
    return Math.min(startTime, latest);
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
        const result: IngestSymbolResult = { symbol, candles: 0, funding: 0 };
        results[index] = result;
        try {
          if (options.includeCandles !== false) {
            const candleStart = this.candleStart(symbol, options.startTime, endTime, options);
            if (candleStart !== null) {
              result.candles = await this.withRetry(() =>
                backfillCandles(this.client, this.repository, symbol, candleStart, endTime));
            }
          }
          if (options.includeFunding !== false) {
            const fundingStart = this.fundingStart(symbol, options.startTime, endTime, options);
            if (fundingStart !== null) {
              result.funding = await this.withRetry(() =>
                backfillFunding(this.client, this.repository, symbol, fundingStart, endTime));
            }
          }
        } catch (error) {
          result.error = error instanceof Error ? error.message : String(error);
        }
        completedCount += 1;
        options.onSymbolCompleted?.(result, completedCount, symbols.length);
        if (requestGapMs) await delay(requestGapMs);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, symbols.length) }, () => worker()));

    const completed = results.filter((result) => !result.error);
    return {
      requested: symbols.length,
      completed: completed.length,
      failed: results.filter((result) => result.error).length,
      candlesSaved: completed.reduce((sum, result) => sum + result.candles, 0),
      fundingSaved: completed.reduce((sum, result) => sum + result.funding, 0),
      results,
    };
  }
}
