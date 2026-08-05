/**
 * 回测与模拟交易共用的成本模型（STRATEGY.md 7.4）。
 *
 * 手续费和成本地板两侧一致；**滑点只在模拟交易侧启用**：
 * `DATA_MODEL.md` 第 4 节明确「历史 open interest 与 impact 价差无法重建」，
 * 回测区间没有逐 bar 的 impactPxs，用当前值回填会凭空造出一份并不存在的
 * 历史深度。模拟交易有实时 impactPxs，因此按盘口成交并单独记录滑点。
 */
import { COST_FLOOR_MULTIPLE, DEFAULT_TAKER_FEE_RATE } from '../../../shared/constants.js';
import type { AssetContext } from '../../../shared/types.js';

export interface FillPrice {
  price: number;
  /** 相对参考价的滑点金额（每单位名义），未成交方向为 0 */
  slippagePct: number;
  /** false 表示盘口缺失、退回 markPx，结果里必须标注成本不完整 */
  slippageModeled: boolean;
}

/** 双边 taker 手续费按名义价值计算，一次完整配对交易共 4 笔成交。 */
export function takerFee(notional: number, feeRate = DEFAULT_TAKER_FEE_RATE): number {
  return Math.abs(notional) * feeRate;
}

/**
 * 按 impactPxs 隐含的深度取成交价：买用 impactAsk、卖用 impactBid。
 * 拿不到盘口时退回 markPx 并标记未建模，不给「零滑点」的默认待遇。
 */
export function impactFillPrice(context: AssetContext, direction: 1 | -1): FillPrice {
  const reference = context.midPx ?? context.markPx;
  const quoted = direction === 1 ? context.impactAskPx : context.impactBidPx;
  if (quoted === null || !Number.isFinite(quoted) || quoted <= 0 || !(reference > 0)) {
    return { price: context.markPx, slippagePct: 0, slippageModeled: false };
  }
  // 买价高于中价、卖价低于中价都是成本，取正号。
  const slippagePct = Math.max(0, direction === 1
    ? quoted / reference - 1
    : 1 - quoted / reference);
  return { price: quoted, slippagePct, slippageModeled: true };
}

/**
 * 一次完整配对交易的往返成本下界：4 笔 taker 手续费 + 两腿各两次半价差。
 * 盘口缺失的腿按 0 计入，返回的 `complete` 为 false，调用方不得把它当作
 * 「成本很低」，而应视为成本未知。
 */
export function roundTripCostPct(input: {
  feeRate: number;
  leaderSpreadBps: number | null;
  followerSpreadBps: number | null;
}): { cost: number; complete: boolean } {
  const half = (bps: number | null): number => (bps === null ? 0 : bps / 10_000 / 2);
  const cost = 4 * input.feeRate
    + 2 * half(input.leaderSpreadBps)
    + 2 * half(input.followerSpreadBps);
  return {
    cost,
    complete: input.leaderSpreadBps !== null && input.followerSpreadBps !== null,
  };
}

/**
 * 成本地板约束：预期单次收益必须至少为往返成本的 `multiple` 倍，
 * 否则不进入可交易集合。成本未知时直接判定不通过。
 */
export function meetsCostFloor(
  expectedReturnPct: number,
  cost: { cost: number; complete: boolean },
  multiple = COST_FLOOR_MULTIPLE,
): boolean {
  if (!cost.complete) return false;
  return expectedReturnPct >= cost.cost * multiple;
}
