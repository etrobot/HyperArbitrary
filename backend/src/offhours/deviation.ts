/**
 * 休市偏离路径与波动率统计。
 *
 * 每个休市段把 Hyperliquid 5m 收盘价与正股参照价对比，输出偏离路径的极值、
 * 波动率、触发与回归情况，并把窗口末端的残余偏离和次日开盘 gap 放在一起，
 * 用来区分"错价"（开盘回归）与"提前定价"（开盘兑现）。
 */
import { BARS_PER_YEAR } from '../../../shared/constants.js';
import type {
  CandleBar,
  OffHoursConfig,
  OffHoursSessionStat,
  StockDailyBar,
} from '../../../shared/types.js';
import type { OffHoursWindow } from './calendar.js';

export function mean(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

/** 线性插值分位数；样本量小时避免"p90 直接等于最大值"。 */
export function quantile(values: number[], probability: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const position = (sorted.length - 1) * Math.min(1, Math.max(0, probability));
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

export function standardDeviation(values: number[]): number | null {
  if (values.length < 2) return null;
  const average = mean(values)!;
  const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export function correlation(xs: number[], ys: number[]): number | null {
  if (xs.length !== ys.length || xs.length < 3) return null;
  const meanX = mean(xs)!;
  const meanY = mean(ys)!;
  let covariance = 0;
  let varianceX = 0;
  let varianceY = 0;
  for (let index = 0; index < xs.length; index += 1) {
    const dx = xs[index]! - meanX;
    const dy = ys[index]! - meanY;
    covariance += dx * dy;
    varianceX += dx * dx;
    varianceY += dy * dy;
  }
  if (varianceX <= 0 || varianceY <= 0) return null;
  return covariance / Math.sqrt(varianceX * varianceY);
}

export interface OffHoursSessionSeries {
  /** 参与统计与回测的 bar（已按窗口裁剪，按时间升序） */
  bars: CandleBar[];
  /** 与 `bars` 一一对应的偏离（小数，非百分比） */
  deviations: number[];
  referencePrice: number;
}

export interface SessionAnalysis {
  stat: OffHoursSessionStat;
  /** 只有 `stat.status === 'ok'` 时才有值，供策略引擎复用同一份序列 */
  series: OffHoursSessionSeries | null;
}

/**
 * 收盘那一刻的 HL 价格：取最后一根**已经收线**的 bar。
 *
 * 不能用 `bar.timestamp <= at`：那会取到 16:00 开始的那根，它覆盖 16:00–16:05，
 * 财报日盘后消息就落在这五分钟里，参照价护栏会把正常的盘后跳空误判成复权错配。
 */
function priceAtClose(bars: CandleBar[], at: number): number | null {
  let candidate: number | null = null;
  for (const bar of bars) {
    if (bar.closeTimestamp <= at) candidate = bar.close;
    else break;
  }
  return candidate;
}

export interface AnalyzeSessionInput {
  symbol: string;
  ticker: string;
  window: OffHoursWindow;
  /** 该标的的全部 5m bar（升序），函数内部按窗口裁剪 */
  bars: CandleBar[];
  stockByDate: Map<string, StockDailyBar>;
  config: OffHoursConfig;
  minCoverage: number;
  mismatchLimit: number;
}

export function analyzeSession(input: AnalyzeSessionInput): SessionAnalysis {
  const { window, config } = input;
  const sessionStock = input.stockByDate.get(window.sessionDate) ?? null;
  const nextStock = input.stockByDate.get(window.nextTradeDate) ?? null;
  const windowBars = input.bars.filter((bar) => bar.timestamp >= window.windowStart && bar.timestamp < window.windowEnd);

  // 参照价护栏需要收盘时刻的 HL 价格：在完整 bar 列表上取，因为该 bar 落在
  // 休市窗口开始之前（窗口从 16:00 起算，护栏要的是 15:55–16:00 那根）。
  const hlSessionClosePrice = priceAtClose(input.bars, window.sessionCloseAt);

  const base: OffHoursSessionStat = {
    symbol: input.symbol,
    ticker: input.ticker,
    sessionDate: window.sessionDate,
    nextTradeDate: window.nextTradeDate,
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    status: 'ok',
    referencePrice: null,
    stockClose: sessionStock?.close ?? null,
    nextOpen: nextStock?.open ?? null,
    nextClose: nextStock?.close ?? null,
    hlSessionClosePrice,
    referenceMismatchPct: null,
    barCount: windowBars.length,
    expectedBars: window.expectedBars,
    coverage: window.expectedBars > 0 ? windowBars.length / window.expectedBars : 0,
    maxDeviationPct: null,
    minDeviationPct: null,
    maxAbsDeviationPct: null,
    maxAbsDeviationAt: null,
    terminalDeviationPct: null,
    deviationVolPct: null,
    annualizedVolPct: null,
    triggered: false,
    firstTriggerAt: null,
    firstTriggerDeviationPct: null,
    reverted: false,
    revertedAfterMs: null,
    maxAdverseExcursionPct: null,
    nextOpenGapPct: null,
    unrealizedGapPct: null,
  };

  const referencePrice = config.referenceMode === 'hl_session_close'
    ? hlSessionClosePrice
    : sessionStock?.close ?? null;
  if (referencePrice === null || referencePrice <= 0) {
    return { stat: { ...base, status: 'no_reference' }, series: null };
  }
  base.referencePrice = referencePrice;

  // 参照价一致性：HL 在收盘时刻的价格必须贴合正股收盘价，否则说明复权错配、
  // 映射错误或数据异常，该段整体排除，而不是让错误基准污染统计与回测。
  if (sessionStock && hlSessionClosePrice !== null && sessionStock.close > 0) {
    const mismatch = (hlSessionClosePrice - sessionStock.close) / sessionStock.close;
    base.referenceMismatchPct = mismatch * 100;
    if (Math.abs(mismatch) > input.mismatchLimit) {
      return { stat: { ...base, status: 'reference_mismatch' }, series: null };
    }
  }

  if (!windowBars.length) return { stat: { ...base, status: 'no_bars' }, series: null };
  if (base.coverage < input.minCoverage) return { stat: { ...base, status: 'insufficient_bars' }, series: null };

  const deviations = windowBars.map((bar) => (bar.close - referencePrice) / referencePrice);
  let maxDeviation = deviations[0]!;
  let minDeviation = deviations[0]!;
  let maxAbsDeviation = Math.abs(deviations[0]!);
  let maxAbsDeviationAt = windowBars[0]!.timestamp;
  for (let index = 0; index < deviations.length; index += 1) {
    const deviation = deviations[index]!;
    if (deviation > maxDeviation) maxDeviation = deviation;
    if (deviation < minDeviation) minDeviation = deviation;
    if (Math.abs(deviation) > maxAbsDeviation) {
      maxAbsDeviation = Math.abs(deviation);
      maxAbsDeviationAt = windowBars[index]!.timestamp;
    }
  }

  const increments: number[] = [];
  for (let index = 1; index < deviations.length; index += 1) {
    increments.push(deviations[index]! - deviations[index - 1]!);
  }
  const incrementSigma = standardDeviation(increments);

  // 首次越过开仓阈值之后：该方向上的最大不利延伸，以及是否在窗口结束前回归。
  let firstTriggerIndex = -1;
  for (let index = 0; index < deviations.length; index += 1) {
    if (Math.abs(deviations[index]!) >= config.entryDeviation) { firstTriggerIndex = index; break; }
  }
  let maxAdverseExcursion: number | null = null;
  let reverted = false;
  let revertedAfterMs: number | null = null;
  if (firstTriggerIndex >= 0) {
    const triggerDeviation = deviations[firstTriggerIndex]!;
    const sign = Math.sign(triggerDeviation);
    let worst = Math.abs(triggerDeviation);
    for (let index = firstTriggerIndex; index < deviations.length; index += 1) {
      const deviation = deviations[index]!;
      // 不利方向 = 偏离继续朝触发方向扩大
      worst = Math.max(worst, sign * deviation);
      if (!reverted && Math.abs(deviation) <= config.exitDeviation) {
        reverted = true;
        revertedAfterMs = windowBars[index]!.timestamp - windowBars[firstTriggerIndex]!.timestamp;
      }
    }
    maxAdverseExcursion = worst;
  }

  const terminalDeviation = deviations.at(-1)!;
  // 次日开盘相对同一参照价的 gap：与 terminalDeviation 对照即可看出休市偏离
  // 究竟是错价（开盘回归、gap 接近 0）还是提前定价（开盘兑现、gap ≈ 偏离）。
  const nextOpenGap = nextStock ? (nextStock.open - referencePrice) / referencePrice : null;

  return {
    stat: {
      ...base,
      maxDeviationPct: maxDeviation * 100,
      minDeviationPct: minDeviation * 100,
      maxAbsDeviationPct: maxAbsDeviation * 100,
      maxAbsDeviationAt,
      terminalDeviationPct: terminalDeviation * 100,
      deviationVolPct: incrementSigma === null ? null : incrementSigma * 100,
      annualizedVolPct: incrementSigma === null ? null : incrementSigma * Math.sqrt(BARS_PER_YEAR) * 100,
      triggered: firstTriggerIndex >= 0,
      firstTriggerAt: firstTriggerIndex >= 0 ? windowBars[firstTriggerIndex]!.timestamp : null,
      firstTriggerDeviationPct: firstTriggerIndex >= 0 ? deviations[firstTriggerIndex]! * 100 : null,
      reverted,
      revertedAfterMs,
      maxAdverseExcursionPct: maxAdverseExcursion === null ? null : maxAdverseExcursion * 100,
      nextOpenGapPct: nextOpenGap === null ? null : nextOpenGap * 100,
      unrealizedGapPct: nextOpenGap === null ? null : (terminalDeviation - nextOpenGap) * 100,
    },
    series: { bars: windowBars, deviations, referencePrice },
  };
}
