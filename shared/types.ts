export interface MarketMetadata {
  symbol: string;
  szDecimals: number;
  maxLeverage: number;
  marginTableId: number | null;
  isDelisted: boolean;
  /** 只能逐仓的市场无法参与组合保证金，双腿配对需要单独处理或排除 */
  onlyIsolated: boolean;
}

export interface AssetContext {
  symbol: string;
  markPx: number;
  midPx: number | null;
  oraclePx: number | null;
  prevDayPx: number | null;
  /** 当前小时资金费率（Hyperliquid 按小时结算） */
  funding: number | null;
  premium: number | null;
  openInterest: number | null;
  dayNtlVlm: number;
  dayBaseVlm: number | null;
  /** 名义 impact notional 对应的买一/卖一，用于估算可执行价差 */
  impactBidPx: number | null;
  impactAskPx: number | null;
}

export interface MarketRankingItem extends MarketMetadata, AssetContext {
  rank: number;
  /** (impactAsk - impactBid) / midPx，单位 bp；无法计算时为 null */
  spreadBps: number | null;
}

export interface MarketRankingSnapshot {
  id: string;
  capturedAt: string;
  /** meta.universe 中的合约总数（含已下架） */
  universeCount: number;
  /** 通过流动性与可交易性过滤、进入排行的合约数 */
  eligibleCount: number;
  rankings: MarketRankingItem[];
}

export interface HealthPayload {
  status: 'ok';
  service: 'hyperarbitrary';
  version: string;
  schemaVersion: number;
  databasePath: string;
  latestSnapshotAt: string | null;
}
