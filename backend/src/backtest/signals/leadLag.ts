/**
 * Lead-Lag 冲击信号、配对平仓判定与两腿配比。
 *
 * 静态组合、动态 walk-forward 和模拟交易都只调用这里的函数，确保三条路径
 * 使用同一套信号、持仓周期和止盈止损语义。
 */
import {
  BAR_MS,
  MAX_AUTO_HOLD_BARS,
  MIN_AUTO_HOLD_BARS,
  SIGNAL_MIN_VOLATILITY_SAMPLES,
  SIGNAL_VOLATILITY_LOOKBACK_BARS,
} from '../../../../shared/constants.js';
import type {
  PairExitDecision,
  PairExitInput,
  PairSide,
  ShockSignal,
  ShockSignalInput,
} from './types.js';

function at(values: ArrayLike<number>, index: number): number {
  const value = values[index];
  if (value === undefined) throw new Error(`信号序列缺少下标 ${index}`);
  return value;
}

function average(values: ArrayLike<number>): number {
  if (!values.length) return 0;
  let total = 0;
  for (let i = 0; i < values.length; i += 1) total += values[i]!;
  return total / values.length;
}

function standardDeviation(values: ArrayLike<number>): number {
  if (values.length < 2) return 0;
  const m = average(values);
  let total = 0;
  for (let i = 0; i < values.length; i += 1) total += (values[i]! - m) ** 2;
  return Math.sqrt(total / values.length);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 入场发生在 entryTimestamp 对应 bar 的开盘，退出判定使用当前 bar 的收盘价。
 * 因此入场 bar 收盘时已经完整持有 1 根；按时间差计算可避免全局时间轴缺口
 * 把真实持仓时长压缩成“观察到的 bar 数”。
 */
export function heldBarsAtBarClose(entryTimestamp: number, barTimestamp: number): number {
  const elapsedToClose = barTimestamp + BAR_MS - entryTimestamp;
  if (!Number.isFinite(elapsedToClose) || elapsedToClose <= 0) return 0;
  return Math.floor(elapsedToClose / BAR_MS);
}

/** Candle timestamp 是 bar 开始时间；收盘成交记在下一根 5m 边界。 */
export function barCloseBoundaryTimestamp(barTimestamp: number): number {
  return barTimestamp + BAR_MS;
}

/** 关系符号决定 follower 腿方向；leader 腿始终相反，两腿净额化后接近 beta 中性。 */
export function sidesForRelation(relationSign: 1 | -1): {
  side: PairSide;
  leaderDirection: 1 | -1;
  followerDirection: 1 | -1;
} {
  const side: PairSide = relationSign > 0 ? 'long_follower' : 'short_follower';
  const followerDirection: 1 | -1 = side === 'long_follower' ? 1 : -1;
  return { side, leaderDirection: followerDirection === 1 ? -1 : 1, followerDirection };
}

/**
 * 领先腿冲击信号。
 *
 * 波动率只用 `index` **之前**的样本估计，`index` 自身是被判定的冲击，
 * 因此该函数在任何调用点都不会读到判定时点之后的数据。
 */
export function evaluateShockSignal(input: ShockSignalInput): ShockSignal {
  const lookbackBars = input.lookbackBars ?? SIGNAL_VOLATILITY_LOOKBACK_BARS;
  const minSamples = input.minSamples ?? SIGNAL_MIN_VOLATILITY_SAMPLES;
  const directions = sidesForRelation(input.relationSign);
  const idle: ShockSignal = { triggered: false, z: null, volatility: null, ...directions };

  if (input.index < 1 || input.index >= input.leaderReturns.length) return idle;
  const lookbackLength = Math.min(lookbackBars, input.index);
  if (lookbackLength < minSamples) return idle;
  let volatility = input.precomputedVolatility;
  if (volatility === undefined) {
    let sum = 0; let sumSquares = 0;
    const start = input.index - lookbackLength;
    for (let i = start; i < input.index; i += 1) {
      const value = at(input.leaderReturns, i);
      sum += value; sumSquares += value * value;
    }
    const mean = sum / lookbackLength;
    volatility = Math.sqrt(Math.max(0, sumSquares / lookbackLength - mean * mean));
  }
  if (!(volatility > 0)) return idle;

  const z = at(input.leaderReturns, input.index) / volatility;
  return {
    triggered: Math.abs(z) >= input.signalZ,
    z,
    volatility,
    ...directions,
  };
}

/**
 * 配对级平仓判定。收益口径是两腿合计盈亏 / 该配对占用名义价值，
 * 已扣手续费与已结算 funding（STRATEGY.md 7.3）。
 */
export function evaluatePairExit(input: PairExitInput): PairExitDecision {
  const currentReturn = input.notional > 0
    ? input.grossReturn + input.funding / input.notional - input.entryFee / input.notional
    : input.grossReturn;
  const reason = currentReturn >= input.takeProfitPct
    ? 'take_profit'
    : currentReturn <= -input.stopLossPct
      ? 'stop_loss'
      : input.heldBars >= input.maxHoldBars
        ? 'timeout'
        : null;
  return { reason, currentReturn };
}

/**
 * 超时窗口必须与该配对的 lag 绑定：模型断言的是 `t` 冲击、`t+lag` 响应，
 * 与 lag 无关的固定持有期会在响应发生前后各承担无效方向敞口（STRATEGY.md 5）。
 */
export function resolveMaxHoldBars(lagBars: number, override?: number | null): number {
  if (override !== null && override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.trunc(override);
  }
  return clamp(2 * lagBars, MIN_AUTO_HOLD_BARS, MAX_AUTO_HOLD_BARS);
}

/**
 * 两腿配比用的 beta：follower 对 leader 的 OLS 斜率取绝对值。
 * 下界 0.1 防止近似零斜率把 leader 腿的名义放大到整笔仓位。
 */
export function pairBeta(followerReturns: ArrayLike<number>, leaderReturns: ArrayLike<number>): number {
  const xm = average(leaderReturns);
  const ym = average(followerReturns);
  let denominator = 0;
  for (let i = 0; i < leaderReturns.length; i += 1) denominator += (leaderReturns[i]! - xm) ** 2;
  if (denominator <= 1e-12) return 1;
  let numerator = 0;
  for (let i = 0; i < leaderReturns.length; i += 1) numerator += (leaderReturns[i]! - xm) * (at(followerReturns, i) - ym);
  const slope = numerator / denominator;
  return Math.max(0.1, Math.abs(slope));
}

/** 两腿名义拆分：follower 拿 1 份、leader 拿 beta 份，合计等于配对名义。 */
export function splitPairNotional(notional: number, beta: number): {
  leaderNotional: number;
  followerNotional: number;
} {
  const followerNotional = notional / (1 + beta);
  return { leaderNotional: notional - followerNotional, followerNotional };
}

/** 两腿价格变动带来的配对合计收益率，未扣成本。 */
export function pairGrossReturn(input: {
  leaderNotional: number;
  followerNotional: number;
  leaderDirection: 1 | -1;
  followerDirection: 1 | -1;
  leaderEntryPrice: number;
  followerEntryPrice: number;
  leaderPrice: number;
  followerPrice: number;
  notional: number;
}): number {
  if (!(input.notional > 0)) return 0;
  const leader = input.leaderNotional * input.leaderDirection
    * (input.leaderPrice / input.leaderEntryPrice - 1);
  const follower = input.followerNotional * input.followerDirection
    * (input.followerPrice / input.followerEntryPrice - 1);
  return (leader + follower) / input.notional;
}
