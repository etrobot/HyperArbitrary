/**
 * 休市偏离双向策略：核心仓 + 动态对冲。
 *
 * 逐个休市段独立运行，仓位不跨配置窗口：每段最后一根 bar 无条件强制平仓。
 *
 * 与用户伪代码的两处有意偏差，均在对应位置标注：
 * 1. `execute_hedge` 原文对"减少对冲"也用剩余加仓容量做上限，容量打满时永远
 *    减不掉；这里改为加仓受剩余容量限制、减仓受当前对冲仓限制。
 * 2. `is_tradeable` 的 bid/ask 深度与 spread 过滤在历史数据里不可复原
 *    （`impactPxs` 只存在于实时快照），回测用固定 `slippageBps` 与单根 bar
 *    名义成交额下限代偿，不做静默近似。
 */
import { BAR_MS, HOUR_MS } from '../../../shared/constants.js';
import type {
  OffHoursConfig,
  OffHoursExitReason,
  OffHoursFill,
  OffHoursFillAction,
  OffHoursStrategyMetrics,
  OffHoursTrade,
} from '../../../shared/types.js';
import type { OffHoursSessionSeries } from './deviation.js';

/** 逐段收益年化用交易日口径，而不是 5m bar：一个休市段只产出一个收益观测。 */
const TRADING_DAYS_PER_YEAR = 252;

export interface OffHoursSessionInput {
  symbol: string;
  ticker: string;
  sessionDate: string;
  series: OffHoursSessionSeries;
  config: OffHoursConfig;
  /** UTC 整点 → 该小时的 funding 费率 */
  fundingByHour: Map<number, number>;
  /** false 时完全不做对冲，作为"只有核心仓"的影子对照组 */
  hedgeEnabled: boolean;
  /** 组合状态机预先选定的首个入场时点；缺省时保留单标的测试/诊断行为。 */
  selectedEntry?: { timestamp: number; score: number; rank: number };
}

interface PositionState {
  coreQty: number;
  hedgeQty: number;
  /** 现金流累计：买入为负、卖出为正，全部按 bar 收盘价计，滑点单列 */
  cashFlow: number;
  corePrice: number;
  lastHedgePrice: number;
  entryTimestamp: number;
  entryDeviation: number;
  entryScore: number;
  entryRank: number;
  fees: number;
  slippage: number;
  funding: number;
  hedgeCount: number;
  maxHedgeSize: number;
  fills: OffHoursFill[];
}

function roundTripCost(config: OffHoursConfig): number {
  return 2 * (config.feeRate + config.slippageBps / 10_000);
}

/**
 * 记一笔成交。成交价记 bar 收盘价，滑点作为独立成本单列，
 * 这样 grossPnl 就是纯价格变动，成本结构可以逐项审计。
 */
function record(
  state: PositionState,
  config: OffHoursConfig,
  action: OffHoursFillAction,
  direction: 1 | -1,
  size: number,
  price: number,
  timestamp: number,
  deviation: number,
): void {
  const notional = size * price;
  const fee = notional * config.feeRate;
  const slippage = notional * (config.slippageBps / 10_000);
  state.cashFlow -= direction * notional;
  state.fees += fee;
  state.slippage += slippage;
  state.fills.push({
    timestamp,
    action,
    direction,
    size,
    price,
    notional,
    fee,
    slippage,
    deviationPct: deviation * 100,
  });
}

function closePosition(
  state: PositionState,
  config: OffHoursConfig,
  price: number,
  timestamp: number,
  deviation: number,
  reason: OffHoursExitReason,
  symbol: string,
  ticker: string,
  sessionDate: string,
): OffHoursTrade {
  if (state.hedgeQty !== 0) {
    const direction: 1 | -1 = state.hedgeQty > 0 ? -1 : 1;
    record(state, config, 'close_hedge', direction, Math.abs(state.hedgeQty), price, timestamp, deviation);
    state.hedgeQty = 0;
  }
  if (state.coreQty !== 0) {
    const direction: 1 | -1 = state.coreQty > 0 ? -1 : 1;
    record(state, config, 'close_core', direction, Math.abs(state.coreQty), price, timestamp, deviation);
  }
  const side = state.coreQty > 0 ? 'long' as const : 'short' as const;
  const coreSize = Math.abs(state.coreQty);
  state.coreQty = 0;

  const grossPnl = state.cashFlow;
  const pnl = grossPnl - state.fees - state.slippage - state.funding;
  const coreNotional = coreSize * state.corePrice;
  return {
    symbol,
    ticker,
    sessionDate,
    side,
    entryTimestamp: state.entryTimestamp,
    exitTimestamp: timestamp,
    entryDeviationPct: state.entryDeviation * 100,
    entryScorePct: state.entryScore * 100,
    entryRank: state.entryRank,
    exitDeviationPct: deviation * 100,
    exitReason: reason,
    coreSize,
    corePrice: state.corePrice,
    maxHedgeSize: state.maxHedgeSize,
    hedgeCount: state.hedgeCount,
    grossPnl,
    fees: state.fees,
    slippage: state.slippage,
    funding: state.funding,
    pnl,
    returnPct: coreNotional > 0 ? (pnl / coreNotional) * 100 : 0,
    holdBars: Math.max(0, Math.floor((timestamp - state.entryTimestamp) / BAR_MS)),
    fills: state.fills,
  };
}

/** 单个休市段的状态机；组合模式传入 selectedEntry 后只执行该次截面入场。 */
export function runOffHoursSession(input: OffHoursSessionInput): OffHoursTrade[] {
  const { config, series } = input;
  const { bars, deviations } = series;
  const trades: OffHoursTrade[] = [];
  const minimumEdge = config.minExpectedEdge + roundTripCost(config);
  let state: PositionState | null = null;

  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index]!;
    const price = bar.close;
    const deviation = deviations[index]!;
    const isLastBar = index === bars.length - 1;

    // funding 与 Hyperliquid 一致，只在 UTC 整点按净仓位计提。
    if (state && bar.timestamp % HOUR_MS === 0) {
      const rate = input.fundingByHour.get(bar.timestamp);
      if (rate !== undefined) {
        state.funding += (state.coreQty + state.hedgeQty) * price * rate;
      }
    }

    if (!state) {
      if (isLastBar) continue;
      if (input.selectedEntry && bar.timestamp !== input.selectedEntry.timestamp) continue;
      // 休市偏离多为提前定价（开盘兑现）而非错价回归：高偏离做多、低偏离做空。
      const direction = deviation >= config.entryDeviation ? 1 : deviation <= -config.entryDeviation ? -1 : 0;
      if (direction === 0) continue;
      // 过滤器：预期边际必须覆盖往返成本 + 安全边际；funding 太贵或盘太薄不进场。
      if (Math.abs(deviation) - config.exitDeviation < minimumEdge) continue;
      const fundingRate = input.fundingByHour.get(Math.floor(bar.timestamp / HOUR_MS) * HOUR_MS);
      if (fundingRate !== undefined && Math.abs(fundingRate) > config.maxFunding) continue;
      if (bar.estimatedNotionalVolume < config.minBarNotional) continue;

      const size = config.maxCoreNotional / price;
      state = {
        coreQty: direction * size,
        hedgeQty: 0,
        cashFlow: 0,
        corePrice: price,
        lastHedgePrice: price,
        entryTimestamp: bar.timestamp,
        entryDeviation: deviation,
        entryScore: input.selectedEntry?.score ?? Math.max(0, Math.abs(deviation) - config.exitDeviation - roundTripCost(config)),
        entryRank: input.selectedEntry?.rank ?? 1,
        fees: 0,
        slippage: 0,
        funding: 0,
        hedgeCount: 0,
        maxHedgeSize: 0,
        fills: [],
      };
      record(state, config, 'open_core', direction, size, price, bar.timestamp, deviation);
      continue;
    }

    const coreNotional = Math.abs(state.coreQty) * state.corePrice;
    const markedGrossPnl = state.cashFlow + (state.coreQty + state.hedgeQty) * price;
    const estimatedExitNotional = (Math.abs(state.coreQty) + Math.abs(state.hedgeQty)) * price;
    const estimatedExitCost = estimatedExitNotional * (config.feeRate + config.slippageBps / 10_000);
    const markedNetReturn = coreNotional > 0
      ? (markedGrossPnl - state.fees - state.slippage - state.funding - estimatedExitCost) / coreNotional
      : 0;
    if (markedNetReturn >= config.takeProfit) {
      trades.push(closePosition(state, config, price, bar.timestamp, deviation, 'take_profit', input.symbol, input.ticker, input.sessionDate));
      state = null;
      continue;
    }
    if (markedNetReturn <= -config.stopLoss) {
      trades.push(closePosition(state, config, price, bar.timestamp, deviation, 'stop_loss', input.symbol, input.ticker, input.sessionDate));
      state = null;
      continue;
    }
    // 回到参照价附近：全平。
    if (Math.abs(deviation) <= config.exitDeviation) {
      trades.push(closePosition(state, config, price, bar.timestamp, deviation, 'reverted', input.symbol, input.ticker, input.sessionDate));
      state = null;
      continue;
    }

    if (Math.floor((bar.timestamp - state.entryTimestamp) / BAR_MS) >= config.maxHoldBars) {
      trades.push(closePosition(state, config, price, bar.timestamp, deviation, 'max_hold', input.symbol, input.ticker, input.sessionDate));
      state = null;
      continue;
    }

    // 配置窗口结束：无条件强制平仓。
    if (isLastBar) {
      trades.push(closePosition(state, config, price, bar.timestamp, deviation, 'session_end', input.symbol, input.ticker, input.sessionDate));
      state = null;
      continue;
    }

    if (!input.hedgeEnabled) continue;

    const priceChange = state.lastHedgePrice > 0 ? (price - state.lastHedgePrice) / state.lastHedgePrice : 0;
    if (Math.abs(priceChange) < config.hedgeStep) continue;

    // 核心空头：价涨加多头对冲、价跌减对冲；核心多头方向相反。
    const rising = priceChange >= config.hedgeStep;
    const coreIsShort = state.coreQty < 0;
    const adding = coreIsShort ? rising : !rising;

    const coreSize = Math.abs(state.coreQty);
    const currentHedge = Math.abs(state.hedgeQty);
    const step = coreSize * config.hedgeFraction;
    let size: number;
    if (adding) {
      // 偏差 1：加仓受剩余对冲容量与总名义敞口上限限制。
      const hedgeHeadroom = coreSize * config.maxHedgeRatio - currentHedge;
      const notionalHeadroom = (config.maxNotional - (coreSize + currentHedge) * price) / price;
      size = Math.min(step, hedgeHeadroom, notionalHeadroom);
    } else {
      // 偏差 1：减仓只受当前对冲仓限制，不再套用剩余加仓容量。
      size = Math.min(step, currentHedge);
    }
    if (!(size > 0)) continue;

    const hedgeDirection: 1 | -1 = coreIsShort ? (adding ? 1 : -1) : (adding ? -1 : 1);
    record(
      state,
      config,
      adding ? 'add_hedge' : 'reduce_hedge',
      hedgeDirection,
      size,
      price,
      bar.timestamp,
      deviation,
    );
    state.hedgeQty += hedgeDirection * size;
    state.hedgeCount += 1;
    state.maxHedgeSize = Math.max(state.maxHedgeSize, Math.abs(state.hedgeQty));
    state.lastHedgePrice = price;
  }

  return trades;
}

export function emptyMetrics(): OffHoursStrategyMetrics {
  return {
    tradeCount: 0,
    winCount: 0,
    winRate: null,
    grossPnl: 0,
    fees: 0,
    slippage: 0,
    funding: 0,
    totalPnl: 0,
    totalReturnPct: 0,
    maxDrawdownPct: 0,
    sharpe: null,
    avgHoldBars: null,
    takeProfitExitCount: 0,
    stopLossExitCount: 0,
    maxHoldExitCount: 0,
    revertExitCount: 0,
    sessionEndExitCount: 0,
  };
}

/**
 * 逐段结算的绩效指标。`sessionPnls` 按休市段顺序给出，收益率以初始资金为分母，
 * Sharpe 按交易日年化——一个休市段只产生一个收益观测，用 5m 年化会严重虚高。
 */
export function computeOffHoursMetrics(
  trades: OffHoursTrade[],
  sessionPnls: number[],
  initialCapital: number,
): OffHoursStrategyMetrics {
  const metrics = emptyMetrics();
  metrics.tradeCount = trades.length;
  for (const trade of trades) {
    metrics.grossPnl += trade.grossPnl;
    metrics.fees += trade.fees;
    metrics.slippage += trade.slippage;
    metrics.funding += trade.funding;
    metrics.totalPnl += trade.pnl;
    if (trade.pnl > 0) metrics.winCount += 1;
    if (trade.exitReason === 'take_profit') metrics.takeProfitExitCount += 1;
    else if (trade.exitReason === 'stop_loss') metrics.stopLossExitCount += 1;
    else if (trade.exitReason === 'max_hold') metrics.maxHoldExitCount += 1;
    else if (trade.exitReason === 'reverted') metrics.revertExitCount += 1;
    else metrics.sessionEndExitCount += 1;
  }
  metrics.winRate = trades.length ? metrics.winCount / trades.length : null;
  metrics.avgHoldBars = trades.length
    ? trades.reduce((sum, trade) => sum + trade.holdBars, 0) / trades.length
    : null;
  metrics.totalReturnPct = initialCapital > 0 ? (metrics.totalPnl / initialCapital) * 100 : 0;

  let equity = initialCapital;
  let peak = initialCapital;
  let maxDrawdown = 0;
  const returns: number[] = [];
  for (const pnl of sessionPnls) {
    const previous = equity;
    equity += pnl;
    if (previous > 0) returns.push(pnl / previous);
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
  }
  metrics.maxDrawdownPct = maxDrawdown * 100;

  if (returns.length >= 2) {
    const average = returns.reduce((sum, value) => sum + value, 0) / returns.length;
    const variance = returns.reduce((sum, value) => sum + (value - average) ** 2, 0) / (returns.length - 1);
    const deviation = Math.sqrt(variance);
    metrics.sharpe = deviation > 0 ? (average / deviation) * Math.sqrt(TRADING_DAYS_PER_YEAR) : null;
  }
  return metrics;
}
