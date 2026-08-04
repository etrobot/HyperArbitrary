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
