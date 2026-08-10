/**
 * 5m + 日K 混合多尺度趋势状态模块（Phase 4）。
 *
 * 设计原则（docs/STRATEGY.md）：
 * - 连续特征，不使用脆弱的多层硬阈值。
 * - 七类状态用软隶属度，置信度取主/次隶属度差距。
 * - 只能读取观察时点「及之前」的数据，调用方负责传入截至该时刻的 bar 快照，
 *   因此这里天然无未来数据。
 * - 样本不足返回 unknown，不凭空扣分。
 * - 阈值集中在 `TREND_THRESHOLDS`（带配置版本），便于用历史分布重新校准。
 *
 * 数据源分工：
 * - 短周期（24h / 72h 收益、波动、量能）→ 5m bar
 * - 中周期（7d / 14d 斜率与 R²）→ 5m bar
 * - 长周期（30d 斜率、回撤、区间位置、结构）→ 日 K bar
 *   调用方通过 `dailyBars` 传入日 K 数据；缺失时回退到 5m bar 计算。
 */
import {
  BARS_PER_HOUR,
  TREND_BASELINE_BARS,
  TREND_CONFIG_VERSION,
  TREND_DAILY_LONG,
  TREND_DAILY_MIN_SAMPLES,
  TREND_DAILY_STRUCTURE,
  TREND_LONG_BARS,
  TREND_MEDIUM_BARS,
  TREND_MIN_SAMPLES,
  TREND_SHORT_BARS,
  TREND_STRUCTURE_BARS,
} from '../../../shared/constants.js';
import type {
  CandleBar,
  FundingBar,
  TrendAdjustment,
  TrendFeatures,
  TrendFilterMode,
  TrendProfile,
  TrendRegime,
} from '../../../shared/types.js';

export const TREND_THRESHOLDS = {
  version: TREND_CONFIG_VERSION,
  /** 斜率（每小时对数收益）显著上行/下行阈值 */
  slopeUp: 2.5e-4,
  slopeDown: -2.5e-4,
  /** 强趋势（panic / mainline）使用的更陡斜率 */
  slopeStrongUp: 6e-4,
  slopeStrongDown: -6e-4,
  /** 中等周期 R²：趋势的解释力 */
  trendR2: 0.35,
  /** 30d 回撤触发阴跌/恐慌的阈值 */
  drawdownCrash: 0.25,
  drawdownGrind: 0.12,
  /** 量能相对 30d 基线比例，低于此视为缩量 */
  lowVolumeRatio: 0.8,
  /** 72h 已实现波动相对 30d 基线，高于此视为放量/恐慌 */
  highVolRatio: 1.6,
  /** 恐慌暴跌：24h 跌幅阈值 */
  panicDrop24h: -0.06,
  /** 首次回调：距高点回撤阈值 */
  pullbackDrawdown: 0.05,
  /** 高位滞涨：接近高点且长周期方向停滞 */
  stallDrawdown: 0.03,
  /** 箱体：中轴穿越次数下界 */
  boxCrossings: 4,
} as const;

function at<T>(values: T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`趋势序列缺少下标 ${index}`);
  return value;
}
function mean(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}
function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(mean(values.map((v) => (v - m) ** 2)));
}
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
function olsSlope(y: number[]): { slope: number; r2: number } {
  const n = y.length;
  if (n < 3) return { slope: 0, r2: 0 };
  const xm = (n - 1) / 2;
  const ym = mean(y);
  let sxy = 0; let sxx = 0; let syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = i - xm; const dy = at(y, i) - ym;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  if (sxx <= 1e-12) return { slope: 0, r2: 0 };
  const slope = sxy / sxx;
  const r2 = syy <= 1e-12 ? 0 : clamp((sxy * sxy) / (sxx * syy), 0, 1);
  return { slope, r2 };
}

function returns(closes: number[]): number[] {
  const result: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    const p = at(closes, i - 1); const c = at(closes, i);
    if (p > 0 && c > 0) result.push(Math.log(c / p));
  }
  return result;
}

function maxDrawdown(closes: number[]): number {
  let peak = Number.NEGATIVE_INFINITY;
  let mdd = 0;
  for (const c of closes) {
    peak = Math.max(peak, c);
    if (peak > 0) mdd = Math.max(mdd, (peak - c) / peak);
  }
  return mdd;
}

/** 只读取给定 bars 及之前的数据计算趋势特征（bars 由调用方按截止时间截断）。 */
export function computeTrendFeatures(input: {
  symbol: string;
  bars: CandleBar[];
  dailyBars?: CandleBar[];
  funding?: FundingBar[];
}): TrendFeatures {
  const closes = [...input.bars].sort((a, b) => a.timestamp - b.timestamp).map((b) => b.close);
  const vols = [...input.bars].sort((a, b) => a.timestamp - b.timestamp).map((b) => b.volume);
  const zero: TrendFeatures = {
    ret24h: 0, ret72h: 0, vol24h: 0, vol72h: 0,
    slope7d: 0, slope14d: 0, r2_7d: 0, r2_14d: 0,
    slope30d: 0, drawdown30d: 0, rangePosition: 0,
    volumeRatio72h: 0, volRatio72h: 0,
    midCrossings: 0, pullbackSegments: 0, timeSinceHigh30d: 0,
    maxDrawdown24h: 0, maxDrawdown72h: 0, fundingExtreme: 0,
  };
  if (closes.length < TREND_MIN_SAMPLES) return zero;

  const tail = (n: number): number[] => closes.slice(Math.max(0, closes.length - n));
  const retsAll = returns(closes);
  const retsTail = (n: number): number[] => retsAll.slice(Math.max(0, retsAll.length - n));
  const bars = (n: number): number[] => tail(TREND_BASELINE_BARS).slice(-n);

  // ---- 短周期（5m bar） ----
  const short24 = TREND_SHORT_BARS[0];
  const short72 = TREND_SHORT_BARS[1];
  const ret24h = closes.length > short24 ? Math.log(closes[closes.length - 1]! / closes[closes.length - 1 - short24]!) : 0;
  const ret72h = closes.length > short72 ? Math.log(closes[closes.length - 1]! / closes[closes.length - 1 - short72]!) : 0;
  const vol24h = stdev(retsTail(short24));
  const vol72h = stdev(retsTail(short72));
  const wins24 = tail(short24); const wins72 = tail(short72);

  // ---- 中周期（5m bar） ----
  const slope7dRaw = olsSlope(bars(TREND_MEDIUM_BARS[0]!).map((c) => Math.log(c)));
  const slope14dRaw = olsSlope(bars(TREND_MEDIUM_BARS[1]!).map((c) => Math.log(c)));

  // ---- 长周期（优先使用日 K，回退 5m） ----
  const dailyCloses: number[] = input.dailyBars?.length
    ? [...input.dailyBars].sort((a, b) => a.timestamp - b.timestamp).map((b) => b.close)
    : [];
  const hasDaily = dailyCloses.length >= TREND_DAILY_MIN_SAMPLES;

  let slope30d: number;
  let drawdown30d: number;
  let rangePosition: number;
  let timeSinceHigh30d: number;
  let midCrossings: number;
  let pullbackSegments: number;

  if (hasDaily) {
    // 30d 日 K 斜率 → 转换为每小时坡度以对齐阈值
    const dailyTail = dailyCloses.slice(-TREND_DAILY_LONG);
    const logDaily = dailyTail.map((c) => Math.log(c));
    slope30d = olsSlope(logDaily).slope * 24; // 24 小时/日

    drawdown30d = maxDrawdown(dailyTail);
    const dailyHigh = Math.max(...dailyTail);
    const dailyLow = Math.min(...dailyTail);
    rangePosition = dailyHigh > dailyLow ? (dailyTail.at(-1)! - dailyLow) / (dailyHigh - dailyLow) : 0.5;

    // 距 30d 高点的小时数
    let barsSinceHigh = 0;
    for (let i = dailyTail.length - 1; i >= 0; i -= 1) {
      if (at(dailyTail, i) >= dailyHigh * 0.999) { barsSinceHigh = dailyTail.length - 1 - i; break; }
    }
    timeSinceHigh30d = barsSinceHigh * 24; // 日 → 小时

    // 14d 日 K 结构
    const dailyStruct = dailyCloses.slice(-TREND_DAILY_STRUCTURE);
    const sMid = mean(dailyStruct);
    let sCrossings = 0;
    for (let i = 1; i < dailyStruct.length; i += 1) {
      const prev = at(dailyStruct, i - 1) - sMid; const curr = at(dailyStruct, i) - sMid;
      if (prev * curr < 0) sCrossings += 1;
    }
    midCrossings = sCrossings;
    let sPullbacks = 0;
    for (let i = 1; i < dailyStruct.length; i += 1) {
      const prev = at(dailyStruct, i - 1); const curr = at(dailyStruct, i);
      if (prev < sMid && curr >= sMid) sPullbacks += 1;
    }
    pullbackSegments = sPullbacks;
  } else {
    // 回退到 5m bar 计算
    const logCloses30d = bars(TREND_LONG_BARS).map((c) => Math.log(c));
    slope30d = olsSlope(logCloses30d).slope * BARS_PER_HOUR;
    const window = tail(TREND_LONG_BARS);
    const windowHigh = Math.max(...window);
    const windowLow = Math.min(...window);
    drawdown30d = maxDrawdown(window);
    rangePosition = windowHigh > windowLow ? (closes[closes.length - 1]! - windowLow) / (windowHigh - windowLow) : 0.5;

    let barsSinceHigh = 0;
    for (let i = window.length - 1; i >= 0; i -= 1) {
      if (at(window, i) >= windowHigh * 0.999) { barsSinceHigh = window.length - 1 - i; break; }
    }
    timeSinceHigh30d = barsSinceHigh / BARS_PER_HOUR;

    // 14d 5m 结构
    const structure = tail(TREND_STRUCTURE_BARS);
    const sMid = mean(structure);
    let sCrossings = 0;
    for (let i = 1; i < structure.length; i += 1) {
      const prev = at(structure, i - 1) - sMid; const curr = at(structure, i) - sMid;
      if (prev * curr < 0) sCrossings += 1;
    }
    midCrossings = sCrossings;
    let sPullbacks = 0;
    for (let i = 1; i < structure.length; i += 1) {
      const prev = at(structure, i - 1); const curr = at(structure, i);
      if (prev < sMid && curr >= sMid) sPullbacks += 1;
    }
    pullbackSegments = sPullbacks;
  }

  // ---- 量能（始终使用 5m bar） ----
  const baseline = bars(TREND_BASELINE_BARS);
  const volumeRatio72h = baseline.length && vols.length
    ? mean(vols.slice(-short72)) / Math.max(1e-12, mean(vols.slice(-Math.min(TREND_BASELINE_BARS, vols.length))))
    : 0;
  const baselineRets = returns(baseline);
  const volRatio72h = stdev(baselineRets) > 1e-9 ? stdev(retsTail(short72)) / stdev(baselineRets) : 0;

  const fundingRates = (input.funding ?? []).map((f) => f.fundingRate);
  const fundingExtreme = fundingRates.length ? Math.max(...fundingRates.map(Math.abs)) : 0;

  return {
    ret24h, ret72h, vol24h, vol72h,
    slope7d: slope7dRaw.slope * BARS_PER_HOUR, slope14d: slope14dRaw.slope * BARS_PER_HOUR,
    r2_7d: slope7dRaw.r2, r2_14d: slope14dRaw.r2,
    slope30d, drawdown30d, rangePosition,
    volumeRatio72h, volRatio72h,
    midCrossings, pullbackSegments, timeSinceHigh30d,
    maxDrawdown24h: maxDrawdown(wins24), maxDrawdown72h: maxDrawdown(wins72),
    fundingExtreme,
  };
}

/** 七类状态的软隶属度。返回值按总和归一为 0..1，并给出主/次状态与置信度。 */
export function classifyTrend(f: TrendFeatures): {
  regime: TrendRegime;
  membership: number;
  secondary: number;
  confidence: number;
  direction: 'up' | 'down' | 'flat' | 'unknown';
} {
  const t = TREND_THRESHOLDS;
  // 连续亲和度打分，避免硬阈值跳跃。
  const affinity: Record<TrendRegime, number> = {
    mainline_up: Math.max(0, f.slope7d - t.slopeUp) / 5e-4
      * (f.r2_7d > t.trendR2 ? 1 : f.r2_7d / t.trendR2)
      * (f.ret72h > 0 ? 1 : 0.2),
    first_pullback: f.ret24h < 0 && f.slope14d > t.slopeDown && f.drawdown30d < t.pullbackDrawdown
      ? clamp((t.pullbackDrawdown - f.drawdown30d) / t.pullbackDrawdown, 0, 1) : 0,
    high_stall: f.rangePosition > 0.85 && f.drawdown30d < t.stallDrawdown && Math.abs(f.slope7d) < 2e-4
      ? 1 : 0,
    box_range: f.midCrossings >= t.boxCrossings && Math.abs(f.slope14d) < 3e-4
      ? clamp(f.midCrossings / 8, 0, 1) : 0,
    low_volume_noise: f.volumeRatio72h < t.lowVolumeRatio && f.volRatio72h < t.highVolRatio && Math.abs(f.ret72h) < 0.02
      ? clamp((t.lowVolumeRatio - f.volumeRatio72h) / t.lowVolumeRatio, 0, 1) : 0,
    grinding_down: f.slope14d < t.slopeStrongDown && f.drawdown30d > t.drawdownGrind && f.maxDrawdown24h > -0.01
      ? clamp(-f.slope14d / 1e-3, 0, 1) : 0,
    panic_crash: f.maxDrawdown24h > 0.05 && f.volRatio72h > t.highVolRatio
      ? clamp(f.maxDrawdown24h / 0.1, 0, 1) : 0,
    unknown: 0,
  };
  const entries = Object.entries(affinity) as Array<[TrendRegime, number]>;
  const total = entries.reduce((s, [, v]) => s + v, 0);
  if (total <= 1e-9) return { regime: 'unknown', membership: 0, secondary: 0, confidence: 0, direction: 'unknown' };
  const sorted = [...entries].sort((a, b) => b[1] - a[1]);
  const regime = sorted[0]![0];
  const top = sorted[0]![1] / total;
  const secondary = (sorted[1]?.[1] ?? 0) / total;
  const membership = clamp(top, 0, 1);
  const confidence = total > 0 ? clamp(1 - secondary / Math.max(top, 1e-9), 0, 1) : 0;
  const direction: TrendProfile['direction'] = regime === 'unknown'
    ? 'unknown'
    : ['mainline_up', 'first_pullback', 'high_stall'].includes(regime)
      ? 'up'
      : ['grinding_down', 'panic_crash'].includes(regime)
        ? 'down'
        : 'flat';
  return { regime, membership, secondary, confidence, direction };
}

const REGIME_DIRECTION_SCORE: Record<TrendRegime, number> = {
  mainline_up: 1,
  first_pullback: 0.35,
  high_stall: 0.1,
  box_range: 0,
  low_volume_noise: 0,
  grinding_down: -0.6,
  panic_crash: -1,
  unknown: 0,
};

/** 组合成对外的 TrendProfile 并得到 -1..1 方向性趋势分。 */
export function buildTrendProfile(input: {
  symbol: string;
  timestamp: number;
  bars: CandleBar[];
  dailyBars?: CandleBar[];
  funding?: FundingBar[];
}): TrendProfile {
  if ((input.bars ?? []).length < TREND_MIN_SAMPLES) {
    return { symbol: input.symbol, timestamp: input.timestamp, regime: 'unknown', membership: 0, confidence: 0, score: 0, direction: 'unknown', configVersion: TREND_CONFIG_VERSION };
  }
  const features = computeTrendFeatures(input);
  const { regime, membership, confidence, direction } = classifyTrend(features);
  const base = REGIME_DIRECTION_SCORE[regime] * membership * (0.5 + 0.5 * confidence);
  const score = clamp(base, -1, 1);
  return {
    symbol: input.symbol,
    timestamp: input.timestamp,
    regime,
    membership,
    confidence,
    score,
    direction,
    configVersion: TREND_CONFIG_VERSION,
  };
}

/**
 * 配对趋势调整（§8.3）：follower 是主要响应腿，权重 0.7；leader 主要判断
 * 冲击是否有序，权重 0.3。调整值 -1..1，供配对排行加减分与回测建仓前过滤。
 */
export function computeTrendAdjustment(input: {
  follower: TrendProfile;
  leader: TrendProfile;
  side: 'long_follower' | 'short_follower';
}): TrendAdjustment {
  const followerAligned = input.side === 'long_follower'
    ? (input.follower.direction === 'up' ? 1 : input.follower.direction === 'down' ? -1 : 0)
    : (input.follower.direction === 'down' ? 1 : input.follower.direction === 'up' ? -1 : 0);
  const aligned = followerAligned > 0;
  const adjustment = clamp(
    0.7 * input.follower.score + 0.7 * followerAligned * 0.5 + 0.3 * input.leader.score,
    -1, 1,
  );
  return {
    adjustment,
    followerScore: input.follower.score,
    leaderScore: input.leader.score,
    aligned,
  };
}

/** 趋势过滤档位：是否放行某配对交易。 */
export function trendFilterAllows(input: {
  profile: TrendProfile;
  mode: TrendFilterMode;
}): boolean {
  if (input.mode === 'off') return true;
  const { regime, confidence } = input.profile;
  const highConfidence = confidence >= 0.5;
  if (input.mode === 'avoid_chaos') {
    return !(highConfidence && (regime === 'panic_crash' || regime === 'low_volume_noise'));
  }
  if (input.mode === 'trend_aligned') {
    if (highConfidence && (regime === 'panic_crash' || regime === 'low_volume_noise')) return false;
    // 无明确方向（flat/unknown）不放行，避免逆势交易
    return input.profile.direction !== 'flat' && input.profile.direction !== 'unknown';
  }
  if (input.mode === 'strict') {
    return input.profile.direction === 'up' || input.profile.direction === 'down';
  }
  return true;
}
