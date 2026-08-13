/**
 * 正股日 K（腾讯美股接口）。
 *
 * 用户提供的 `usfqkline` 端点返回 JSONP：`<varname>={...}`，且返回键随标的而变
 * ——有前复权数据时是 `qfqday`，没有时退化成 `day`，后者每行还多带 5 个字段。
 * 两种形态的前 6 位都固定为 `[日期, 开, 收, 高, 低, 量]`，解析按位取前 6 位。
 *
 * fetch 由构造函数注入，测试用桩替换，不联网。
 */
import {
  DAY_MS,
  STOCK_DAILY_KLINE_MAX_ROWS,
  STOCK_DAILY_KLINE_URL,
} from '../../../shared/constants.js';
import type { StockDailyBar } from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';
import { etDateString, isTradingDayComplete, parseTradeDate } from '../offhours/calendar.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const REQUEST_HEADERS: Record<string, string> = {
  Accept: '*/*',
  Referer: 'https://gu.qq.com/',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
};

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const REQUEST_GAP_MS = 120;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 剥离 `varname=` 前缀后解析 JSON；接口没有稳定的 content-type，不能直接 response.json()。 */
export function parseJsonpPayload(body: string): unknown {
  const trimmed = body.trim();
  const start = trimmed.indexOf('{');
  if (start < 0) throw new Error('腾讯日 K 响应不含 JSON 主体');
  const end = trimmed.lastIndexOf('}');
  if (end <= start) throw new Error('腾讯日 K 响应 JSON 主体不完整');
  return JSON.parse(trimmed.slice(start, end + 1));
}

/**
 * 从响应体解析日 K。`quoteCode` 用于定位 `data` 下的条目，
 * 兼容 `qfqday`（前复权）与 `day`（无复权数据）两种键。
 */
export function parseStockDailyResponse(payload: unknown, ticker: string, quoteCode: string): StockDailyBar[] {
  const root = payload as { code?: unknown; msg?: unknown; data?: Record<string, unknown> } | null;
  if (!root || typeof root !== 'object') throw new Error(`腾讯日 K 响应格式无效：${quoteCode}`);
  if (finiteNumber(root.code) !== 0) {
    const message = typeof root.msg === 'string' && root.msg ? root.msg : String(root.code);
    throw new Error(`腾讯日 K 返回错误：${quoteCode} ${message}`);
  }
  const entry = root.data?.[quoteCode] as Record<string, unknown> | undefined;
  if (!entry) throw new Error(`腾讯日 K 响应缺少 ${quoteCode}`);
  const rows = (Array.isArray(entry.qfqday) ? entry.qfqday : Array.isArray(entry.day) ? entry.day : null);
  if (!rows) return [];

  const bars: StockDailyBar[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const tradeDate = typeof row[0] === 'string' ? row[0] : '';
    if (!parseTradeDate(tradeDate)) continue;
    const open = finiteNumber(row[1]);
    const close = finiteNumber(row[2]);
    const high = finiteNumber(row[3]);
    const low = finiteNumber(row[4]);
    const volume = finiteNumber(row[5]);
    if (open === null || close === null || high === null || low === null || volume === null) continue;
    if (open <= 0 || close <= 0 || high <= 0 || low <= 0 || volume < 0) continue;
    if (high < Math.max(open, close, low) || low > Math.min(open, close, high)) continue;
    bars.push({ ticker, tradeDate, open, close, high, low, volume });
  }
  bars.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  return bars;
}

export class StockQuoteClient {
  constructor(
    private readonly fetchImpl: FetchLike = fetch,
    private readonly baseUrl: string = STOCK_DAILY_KLINE_URL,
  ) {}

  /** 拉取最近 `days` 根日 K；接口按根数返回，不接受起止时间。 */
  async dailyKline(ticker: string, quoteCode: string, days: number): Promise<StockDailyBar[]> {
    const count = Math.max(2, Math.min(STOCK_DAILY_KLINE_MAX_ROWS, Math.trunc(days)));
    const url = `${this.baseUrl}?_var=kline_dayqfq&param=${encodeURIComponent(`${quoteCode},day,,,${count},qfq`)}`;
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, {
          headers: REQUEST_HEADERS,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`腾讯日 K 请求失败：${quoteCode} ${response.status}`);
        return parseStockDailyResponse(parseJsonpPayload(await response.text()), ticker, quoteCode);
      } catch (error) {
        lastError = error;
        if (attempt < MAX_ATTEMPTS - 1) await delay(300 * 2 ** attempt);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}

export class StockDailyRepository {
  constructor(private readonly database: DatabaseClient) {}

  save(rows: StockDailyBar[], quoteCode: string, now = Date.now()): number {
    if (!rows.length) return 0;
    const statement = this.database.db.prepare(`
      INSERT INTO stock_daily_candles
        (ticker, trade_date, open, close, high, low, volume, quote_code, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticker, trade_date) DO UPDATE SET
        open = excluded.open, close = excluded.close, high = excluded.high,
        low = excluded.low, volume = excluded.volume,
        quote_code = excluded.quote_code, updated_at = excluded.updated_at
    `);
    return this.database.transaction(() => {
      for (const row of rows) {
        statement.run(row.ticker, row.tradeDate, row.open, row.close, row.high, row.low, row.volume, quoteCode, now);
      }
      return rows.length;
    });
  }

  /** `[startDate, endDate]` 闭区间，按交易日升序。 */
  range(ticker: string, startDate: string, endDate: string): StockDailyBar[] {
    return this.database.db.prepare(`
      SELECT ticker, trade_date AS tradeDate, open, close, high, low, volume
      FROM stock_daily_candles
      WHERE ticker = ? AND trade_date >= ? AND trade_date <= ?
      ORDER BY trade_date ASC
    `).all(ticker, startDate, endDate) as unknown as StockDailyBar[];
  }

  count(ticker: string): number {
    const row = this.database.db.prepare('SELECT COUNT(*) AS count FROM stock_daily_candles WHERE ticker = ?')
      .get(ticker) as { count?: number } | undefined;
    return row?.count ?? 0;
  }

  latestTradeDate(ticker: string): string | null {
    const row = this.database.db.prepare('SELECT MAX(trade_date) AS d FROM stock_daily_candles WHERE ticker = ?')
      .get(ticker) as { d?: string | null } | undefined;
    return row?.d ?? null;
  }
}

export interface StockIngestResult {
  ticker: string;
  quoteCode: string;
  saved: number;
  skippedIncomplete: number;
  latestTradeDate: string | null;
  error?: string;
}

/**
 * 回补正股日 K。当日常规时段尚未收盘时最后一根仍在变动，跳过不落库，
 * 收盘之后再次回补会补上（upsert 幂等）。
 */
export class StockQuoteService {
  constructor(
    private readonly client: StockQuoteClient,
    private readonly repository: StockDailyRepository,
  ) {}

  async backfill(
    entries: Array<{ ticker: string; quoteCode: string }>,
    days: number,
    now = Date.now(),
  ): Promise<StockIngestResult[]> {
    const results: StockIngestResult[] = [];
    for (const entry of entries) {
      const result: StockIngestResult = { ticker: entry.ticker, quoteCode: entry.quoteCode, saved: 0, skippedIncomplete: 0, latestTradeDate: null };
      try {
        const bars = await this.client.dailyKline(entry.ticker, entry.quoteCode, days);
        const complete = bars.filter((bar) => isTradingDayComplete(bar.tradeDate, now));
        result.skippedIncomplete = bars.length - complete.length;
        result.saved = this.repository.save(complete, entry.quoteCode, now);
        result.latestTradeDate = complete.at(-1)?.tradeDate ?? null;
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
      }
      results.push(result);
      await delay(REQUEST_GAP_MS);
    }
    return results;
  }

  /** 本地已有的日 K 是否已覆盖到最近一个已收盘交易日，避免每次任务都重复请求。 */
  hasFreshCoverage(ticker: string, now: number, minDays: number): boolean {
    const latest = this.repository.latestTradeDate(ticker);
    if (!latest) return false;
    if (this.repository.count(ticker) < minDays) return false;
    return latest >= lastClosedWeekday(now);
  }
}

/**
 * 最近一个"常规时段应该已经收盘"的工作日。这里忽略假日：假日只会让判定偏保守，
 * 多发一次请求，不会让本地数据停留在过期状态。
 */
export function lastClosedWeekday(now: number): string {
  let cursor = now;
  for (let index = 0; index < 10; index += 1) {
    const date = etDateString(cursor);
    const parts = parseTradeDate(date);
    if (parts) {
      const weekday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
      const isWeekend = weekday === 0 || weekday === 6;
      if (!isWeekend && isTradingDayComplete(date, now)) return date;
    }
    cursor -= DAY_MS;
  }
  return etDateString(now);
}
