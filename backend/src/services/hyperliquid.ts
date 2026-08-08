import type { AssetContext, MarketMetadata } from '../../../shared/types.js';
import {
  BAR_MS,
  HYPERLIQUID_CANDLE_HISTORY_BARS,
  DAY_MS,
  HYPERLIQUID_CANDLE_INTERVAL,
  HYPERLIQUID_DAILY_CANDLE_INTERVAL,
  HYPERLIQUID_REQUEST_TIMEOUT_MS,
  HOUR_MS,
} from '../../../shared/constants.js';

const INFO_RATE_LIMIT_WEIGHT = 1_200;
const INFO_RATE_LIMIT_REFILL_PER_MS = INFO_RATE_LIMIT_WEIGHT / 60_000;
const FUNDING_PAGE_LIMIT = 500;
const RATE_LIMIT_RETRIES = 4;
const MIN_RATE_LIMIT_RETRY_MS = 1_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestedRows(body: Record<string, unknown>, intervalMs: number): number {
  const request = body.req as Record<string, unknown> | undefined;
  const startTime = Number(request?.startTime ?? body.startTime);
  const endTime = Number(request?.endTime ?? body.endTime);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) return 1;
  return Math.max(1, Math.ceil((endTime - startTime) / intervalMs));
}

/**
 * Hyperliquid 的 Info API 按返回条数额外计权重，不能只按请求次数限速。
 * 这里按一页可能返回的最大条数预留权重，避免并发分页把 IP 限额打满。
 */
function estimatedInfoWeight(body: Record<string, unknown>): number {
  if (body.type === 'candleSnapshot') {
    const request = body.req as Record<string, unknown> | undefined;
    const intervalMs = request?.interval === HYPERLIQUID_DAILY_CANDLE_INTERVAL ? DAY_MS : BAR_MS;
    return 20 + Math.ceil(Math.min(requestedRows(body, intervalMs), HYPERLIQUID_CANDLE_HISTORY_BARS) / 60);
  }
  if (body.type === 'fundingHistory') return 20 + Math.ceil(Math.min(requestedRows(body, HOUR_MS), FUNDING_PAGE_LIMIT) / 20);
  return 20;
}

interface RawMetaMarket {
  name?: unknown;
  szDecimals?: unknown;
  maxLeverage?: unknown;
  marginTableId?: unknown;
  isDelisted?: unknown;
  onlyIsolated?: unknown;
}

interface RawMetaResponse {
  universe?: unknown;
}

interface RawAssetContext {
  markPx?: unknown;
  midPx?: unknown;
  oraclePx?: unknown;
  prevDayPx?: unknown;
  funding?: unknown;
  premium?: unknown;
  openInterest?: unknown;
  dayNtlVlm?: unknown;
  dayBaseVlm?: unknown;
  impactPxs?: unknown;
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numberValue = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numberValue) ? numberValue : null;
}

function requiredNumber(value: unknown, field: string): number {
  const parsed = finiteNumber(value);
  if (parsed === null) throw new Error(`Hyperliquid 返回了无效的 ${field}`);
  return parsed;
}

function parseMarket(value: unknown): MarketMetadata {
  const raw = value as RawMetaMarket;
  const symbol = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!symbol) throw new Error('Hyperliquid meta 中缺少合约名称');

  const szDecimals = requiredNumber(raw.szDecimals, `${symbol}.szDecimals`);
  const maxLeverage = requiredNumber(raw.maxLeverage, `${symbol}.maxLeverage`);
  const marginTableId = finiteNumber(raw.marginTableId);
  return {
    symbol,
    szDecimals,
    maxLeverage,
    marginTableId: marginTableId === null ? null : Math.trunc(marginTableId),
    isDelisted: raw.isDelisted === true,
    onlyIsolated: raw.onlyIsolated === true,
  };
}

function parseContext(symbol: string, value: unknown): AssetContext | null {
  const raw = value as RawAssetContext;
  const markPx = finiteNumber(raw.markPx);
  const dayNtlVlm = finiteNumber(raw.dayNtlVlm);
  if (markPx === null || markPx <= 0 || dayNtlVlm === null || dayNtlVlm < 0) {
    return null;
  }
  // impactPxs 是 [bid, ask]；盘口为空时该字段可能缺失或含 null
  const impact = Array.isArray(raw.impactPxs) ? raw.impactPxs : [];
  return {
    symbol,
    markPx,
    midPx: finiteNumber(raw.midPx),
    oraclePx: finiteNumber(raw.oraclePx),
    prevDayPx: finiteNumber(raw.prevDayPx),
    funding: finiteNumber(raw.funding),
    premium: finiteNumber(raw.premium),
    openInterest: finiteNumber(raw.openInterest),
    dayNtlVlm,
    dayBaseVlm: finiteNumber(raw.dayBaseVlm),
    impactBidPx: finiteNumber(impact[0]),
    impactAskPx: finiteNumber(impact[1]),
  };
}

export class HyperliquidClient {
  private availableInfoWeight = INFO_RATE_LIMIT_WEIGHT;
  private lastInfoWeightUpdate = Date.now();

  constructor(
    private readonly infoUrl: string,
    private readonly requestTimeoutMs = HYPERLIQUID_REQUEST_TIMEOUT_MS,
  ) {}

  private async reserveInfoWeight(weight: number): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.availableInfoWeight = Math.min(
        INFO_RATE_LIMIT_WEIGHT,
        this.availableInfoWeight + (now - this.lastInfoWeightUpdate) * INFO_RATE_LIMIT_REFILL_PER_MS,
      );
      this.lastInfoWeightUpdate = now;
      if (this.availableInfoWeight >= weight) {
        this.availableInfoWeight -= weight;
        return;
      }
      const waitMs = (weight - this.availableInfoWeight) / INFO_RATE_LIMIT_REFILL_PER_MS;
      await delay(Math.max(50, Math.ceil(waitMs)));
    }
  }

  private async info<T>(body: Record<string, unknown>): Promise<T> {
    const weight = estimatedInfoWeight(body);
    for (let attempt = 0; attempt <= RATE_LIMIT_RETRIES; attempt += 1) {
      await this.reserveInfoWeight(weight);
      const response = await fetch(this.infoUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
        const retryAfterSeconds = Number(response.headers.get('retry-after'));
        const retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? retryAfterSeconds * 1_000
          : MIN_RATE_LIMIT_RETRY_MS * 2 ** attempt;
        await delay(Math.max(MIN_RATE_LIMIT_RETRY_MS, retryAfterMs));
        continue;
      }
      if (!response.ok) {
        throw new Error(`Hyperliquid Info API 请求失败：${response.status}`);
      }
      return (await response.json()) as T;
    }
    throw new Error('Hyperliquid Info API 请求因限流重试耗尽');
  }

  /**
   * 元数据与实时上下文必须来自同一次响应：universe 与 assetCtxs 按下标对齐，
   * 分两次请求会在上架/下架时错位，因此不额外单独调用 `meta`。
   */
  async metaAndAssetCtxs(dex: string | null = null): Promise<{
    markets: MarketMetadata[];
    contexts: Array<AssetContext | null>;
  }> {
    const response = await this.info<unknown>({
      type: 'metaAndAssetCtxs',
      ...(dex ? { dex } : {}),
    });
    if (!Array.isArray(response) || response.length < 2) {
      throw new Error('Hyperliquid metaAndAssetCtxs 返回格式无效');
    }
    const meta = response[0] as RawMetaResponse;
    const rawContexts = response[1];
    if (!Array.isArray(meta.universe) || !Array.isArray(rawContexts)) {
      throw new Error('Hyperliquid metaAndAssetCtxs 缺少 universe 或 asset contexts');
    }
    if (meta.universe.length !== rawContexts.length) {
      throw new Error('Hyperliquid universe 与 asset contexts 长度不一致');
    }
    const markets = meta.universe.map((value) => {
      const market = parseMarket(value);
      const rawName = market.symbol;
      const displaySymbol = rawName.replace(/^\w+:/, '');
      return {
        ...market,
        marketType: dex ? 'hip3' as const : 'native' as const,
        dex,
        displaySymbol,
      };
    });
    const contexts = markets.map((market, index) =>
      parseContext(market.symbol, rawContexts[index]),
    );
    return { markets, contexts };
  }

  /** 同时取得原生和 HIP-3（当前官方 xyz DEX）市场，失败由调用方决定是否保留旧快照。 */
  async allMetaAndAssetCtxs(hip3Dex = 'xyz'): Promise<{
    markets: MarketMetadata[];
    contexts: Array<AssetContext | null>;
  }> {
    const [native, hip3] = await Promise.all([
      this.metaAndAssetCtxs(),
      this.metaAndAssetCtxs(hip3Dex),
    ]);
    return {
      markets: [...native.markets, ...hip3.markets],
      contexts: [...native.contexts, ...hip3.contexts],
    };
  }

  async candleSnapshot(
    symbol: string,
    startTime: number,
    endTime: number,
    interval: typeof HYPERLIQUID_CANDLE_INTERVAL | typeof HYPERLIQUID_DAILY_CANDLE_INTERVAL = HYPERLIQUID_CANDLE_INTERVAL,
  ): Promise<unknown[]> {
    const result = await this.info<unknown>({
      type: 'candleSnapshot',
      req: { coin: symbol, interval, startTime, endTime },
    });
    if (!Array.isArray(result)) throw new Error(`Hyperliquid candleSnapshot 返回格式无效：${symbol}`);
    return result;
  }

  async fundingHistory(symbol: string, startTime: number, endTime: number): Promise<unknown[]> {
    const result = await this.info<unknown>({
      type: 'fundingHistory',
      coin: symbol,
      startTime,
      endTime,
    });
    if (!Array.isArray(result)) throw new Error(`Hyperliquid fundingHistory 返回格式无效：${symbol}`);
    return result;
  }
}
