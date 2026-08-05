import {
  DEFAULT_MARKET_LIMIT,
  MAX_SPREAD_BPS,
  MIN_DAY_NTL_VLM,
} from '../../../shared/constants.js';
import type {
  AssetContext,
  MarketMetadata,
  MarketRankingItem,
} from '../../../shared/types.js';

export interface RankingFilters {
  limit: number;
  minDayNtlVlm: number;
  maxSpreadBps: number;
  allowOnlyIsolated: boolean;
}

export const DEFAULT_RANKING_FILTERS: RankingFilters = {
  limit: DEFAULT_MARKET_LIMIT,
  minDayNtlVlm: MIN_DAY_NTL_VLM,
  maxSpreadBps: MAX_SPREAD_BPS,
  allowOnlyIsolated: false,
};

/**
 * 研究用成交额排行：先排除已下架市场，再按 dayNtlVlm 取前 N。
 *
 * 这里故意不套用 minDayNtlVlm / maxSpreadBps，也不排除 onlyIsolated。
 * 成交额和 impact 是研究结果需要观察的特征，不能在研究入口先把 Top 50
 * 截成一个更小的执行池；onlyIsolated 仍会在排行中标记出来供回测风控识别。
 */
export function buildTopVolumeRankings(options: {
  markets: MarketMetadata[];
  contexts: Array<AssetContext | null>;
  limit?: number;
  allowOnlyIsolated?: boolean;
}): MarketRankingItem[] {
  const limit = Math.max(1, Math.trunc(options.limit ?? DEFAULT_MARKET_LIMIT));
  const allowOnlyIsolated = options.allowOnlyIsolated ?? true;
  return options.markets
    .map((market, index) => ({ market, context: options.contexts[index] }))
    .filter((item): item is { market: MarketMetadata; context: AssetContext } => Boolean(item.context))
    .filter(({ market }) => !market.isDelisted && (allowOnlyIsolated || !market.onlyIsolated))
    .map(({ market, context }) => ({
      ...market,
      ...context,
      rank: 0,
      spreadBps: impactSpreadBps(context),
    }))
    .sort((left, right) => right.dayNtlVlm - left.dayNtlVlm)
    .slice(0, limit)
    .map((item, index) => ({ ...item, rank: index + 1 }));
}

export function impactSpreadBps(context: AssetContext): number | null {
  const { impactBidPx, impactAskPx, midPx } = context;
  if (impactBidPx === null || impactAskPx === null) return null;
  const reference = midPx ?? context.markPx;
  if (!Number.isFinite(reference) || reference <= 0) return null;
  const spread = impactAskPx - impactBidPx;
  if (!Number.isFinite(spread) || spread < 0) return null;
  return (spread / reference) * 10_000;
}

/**
 * 成交额排行。名次只决定展示顺序，是否进入研究池由绝对流动性门槛决定：
 * Hyperliquid 第 50 名的 24h 成交额常年不足 100 万美元，
 * 单纯取 Top N 会把往返成本远高于策略目标收益的市场放进配对搜索。
 */
export function buildVolumeRankings(options: {
  markets: MarketMetadata[];
  contexts: Array<AssetContext | null>;
  filters?: Partial<RankingFilters>;
}): MarketRankingItem[] {
  const filters = { ...DEFAULT_RANKING_FILTERS, ...options.filters };
  const eligible: Array<Omit<MarketRankingItem, 'rank'>> = [];

  options.markets.forEach((market, index) => {
    const context = options.contexts[index];
    if (!context) return;
    if (market.isDelisted) return;
    if (market.onlyIsolated && !filters.allowOnlyIsolated) return;
    if (context.dayNtlVlm < filters.minDayNtlVlm) return;

    const spreadBps = impactSpreadBps(context);
    // 拿不到盘口时不给"无价差"的默认待遇，直接判定为不可执行
    if (spreadBps === null || spreadBps > filters.maxSpreadBps) return;

    eligible.push({ ...market, ...context, spreadBps });
  });

  return eligible
    .sort((left, right) => right.dayNtlVlm - left.dayNtlVlm)
    .slice(0, filters.limit)
    .map((item, index) => ({ ...item, rank: index + 1 }));
}
