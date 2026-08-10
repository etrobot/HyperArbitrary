import {
  DEFAULT_FDR_Q,
  DEFAULT_LOOKBACK_BARS,
  DEFAULT_MAX_LAG_BARS,
  DEFAULT_MIN_OVERLAP_BARS,
  DEFAULT_PERMUTATIONS,
  DEFAULT_ROLLING_FOLDS,
  DEFAULT_ROLL_STEP_BARS,
  DEFAULT_ROLLING_VALIDATION_RATIO,
  DEFAULT_TRAIN_RATIO,
  MIN_VALIDATION_BARS,
  RESEARCH_STRATEGY_VERSION,
  TREND_CONFIG_VERSION,
} from '../../../shared/constants.js';
import type {
  CandleBar,
  PairResearchResult,
  ResearchConfig,
  ResearchResult,
  RollingFold,
  RollingResearchResult,
  TrendProfile,
} from '../../../shared/types.js';
import { buildTrendProfile, computeTrendAdjustment } from '../features/trend.js';
import { createRng, type Rng } from '../util/rng.js';
import { buildResearchMatrix, type ResearchMatrix } from './matrix.js';
import { evaluateTypedRange, type LeadLagEvaluation } from './kernels.js';
import { shortlistSignedLagCandidates, signedLagCorrelations } from './fftCrossCorrelation.js';
import { structuredLog } from '../util/structuredLog.js';

export interface ResearchSeries {
  symbol: string;
  bars: CandleBar[];
  /** 日 K 数据，用于 30d 长周期趋势特征计算。可选，缺失时回退到 5m bar。 */
  dailyBars?: CandleBar[];
}

export interface RollingResearchOptions {
  seed?: number;
  strategyVersion?: string;
  dataCutoff?: number;
  datasetVersion?: string | null;
  folds?: number;
  validationRatio?: number;
  rollStepBars?: number;
  minFoldsRatio?: number;
  trend?: boolean;
  generatedAt?: string;
  /** Worker-only callback; never included in serialized research results. */
  progress?: (progress: number) => void;
  /** Benchmark-only phase sink; never serialized. */
  profile?: (stage: string, durationMs: number) => void;
}

export const DEFAULT_RESEARCH_CONFIG: ResearchConfig = {
  lookbackBars: DEFAULT_LOOKBACK_BARS,
  maxLagBars: DEFAULT_MAX_LAG_BARS,
  minOverlapBars: DEFAULT_MIN_OVERLAP_BARS,
  trainRatio: DEFAULT_TRAIN_RATIO,
  fdrQ: DEFAULT_FDR_Q,
  permutations: DEFAULT_PERMUTATIONS,
  maxPairs: 50,
  minLagEdge: 0.03,
};

/**
 * Number of 5m bars needed to build the requested rolling context. The latest
 * fold uses the ordinary lookback window; each earlier fold ends one rolling
 * step sooner, so N folds need exactly N-1 additional steps.
 */
export function rollingContextBars(config: Pick<ResearchConfig, 'lookbackBars'>, options?: Pick<RollingResearchOptions, 'folds' | 'rollStepBars'>): number {
  const folds = Math.max(1, Math.trunc(options?.folds ?? DEFAULT_ROLLING_FOLDS));
  const rollStepBars = Math.max(1, Math.trunc(options?.rollStepBars ?? DEFAULT_ROLL_STEP_BARS));
  return config.lookbackBars + (folds - 1) * rollStepBars;
}

function mean(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}
function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
function at<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`研究序列缺少下标 ${index}`);
  return value;
}
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** FFT wins once repeated pair×lag scans materially exceed transform setup. */
const FFT_SCAN_WORK_THRESHOLD = 50_000;

function betaOffset(y: ArrayLike<number>, yStart: number, x: ArrayLike<number>, xStart: number, length: number): number {
  if (length <= 0) return 0;
  let xSum = 0; let ySum = 0;
  for (let i = 0; i < length; i += 1) { xSum += at(x, xStart + i); ySum += at(y, yStart + i); }
  const xm = xSum / length; const ym = ySum / length;
  let numerator = 0; let denominator = 0;
  for (let i = 0; i < length; i += 1) {
    numerator += (at(x, xStart + i) - xm) * (at(y, yStart + i) - ym);
    denominator += (at(x, xStart + i) - xm) ** 2;
  }
  return denominator <= 1e-14 ? 0 : numerator / denominator;
}

function betaRange(y: ArrayLike<number>, x: ArrayLike<number>, start: number, end: number): number {
  return betaOffset(y, start, x, start, end - start);
}

function beta(y: ArrayLike<number>, x: ArrayLike<number>): number { return betaRange(y, x, 0, x.length); }

type Evaluation = LeadLagEvaluation;

function evaluate(x: ArrayLike<number>, y: ArrayLike<number>, lag: number): Evaluation {
  return evaluateTypedRange(x instanceof Float64Array ? x : Float64Array.from(x), y instanceof Float64Array ? y : Float64Array.from(y), 0, x.length, lag);
}

function qValues(pValues: number[]): number[] {
  const order = pValues.map((p, index) => ({ p, index })).sort((a, b) => a.p - b.p);
  const result = Array.from({ length: pValues.length }, () => 1);
  let previous = 1;
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const rank = i + 1;
    const item = at(order, i);
    previous = Math.min(previous, item.p * order.length / rank);
    result[item.index] = previous;
  }
  return result;
}

function permutationPValue(x: ArrayLike<number>, y: ArrayLike<number>, observed: Evaluation, permutations: number, rng: Rng, minBlock: number): number {
  if (!permutations) return observed.pValue;
  let exceed = 0;
  const length = Math.max(1, y.length);
  const shifted = new Float64Array(y.length);
  // 有种子的整序列循环位移：offset >= maxLag，避免保留原始 lag 对齐；
  // 这不是移动块置换，算法定义由 strategyVersion 固定。
  for (let i = 0; i < permutations; i += 1) {
    const offset = minBlock + rng.int(0, Math.max(1, length - 1));
    for (let j = 0; j < y.length; j += 1) shifted[j] = at(y, (j + offset) % length);
    const candidate = evaluate(x, shifted, observed.lag);
    if (candidate.edge >= observed.edge) exceed += 1;
  }
  return (exceed + 1) / (permutations + 1);
}

function returnsFor(series: ResearchSeries): Map<number, number> {
  const bars = [...series.bars].sort((a, b) => a.timestamp - b.timestamp);
  const result = new Map<number, number>();
  for (let i = 1; i < bars.length; i += 1) {
    const previous = at(bars, i - 1).close; const current = at(bars, i).close;
    if (previous > 0 && current > 0 && Number.isFinite(previous) && Number.isFinite(current)) {
      result.set(at(bars, i).timestamp, Math.log(current / previous));
    }
  }
  return result;
}

interface PairAxis {
  leader: string;
  follower: string;
  basis: 'raw';
  timestamps: number[];
  x: Float64Array<ArrayBufferLike>;
  y: Float64Array<ArrayBufferLike>;
}

export interface PairAxisRejectionSample {
  leader: string;
  follower: string;
  leaderValidBars: number;
  followerValidBars: number;
  overlapBars: number;
  requiredOverlapBars: number;
  reason: 'insufficient_pair_overlap';
}

export interface PairAxisDiagnostics {
  symbolCount: number;
  pairCombinationCount: number;
  pairAxisBuiltCount: number;
  pairAxisRejectedByOverlap: number;
  pairAxisSampleMin: number;
  pairAxisSampleMedian: number;
  pairAxisSampleMax: number;
  pairAxisRejectedSamples: PairAxisRejectionSample[];
}

const sideForSign = (sign: 1 | -1): 'long_follower' | 'short_follower' => (sign > 0 ? 'long_follower' : 'short_follower');

function pairCombinationKey(left: string, right: string): string {
  return left < right ? `${left}\u0000${right}` : `${right}\u0000${left}`;
}

function orientPairAxis(axis: PairAxis, reverse: boolean): PairAxis {
  if (!reverse) return axis;
  return { ...axis, leader: axis.follower, follower: axis.leader, x: axis.y, y: axis.x };
}

function trendAdjustmentFor(pair: PairAxis, seriesMap: Map<string, CandleBar[]>, dailySeriesMap?: Map<string, CandleBar[]>, asOf?: number, cache?: Map<string, TrendProfile>): number {
  const followerBars = seriesMap.get(pair.follower);
  const leaderBars = seriesMap.get(pair.leader);
  const last = pair.timestamps.at(-1);
  if (!followerBars || !leaderBars || !last) return 0;
  const cutoff = asOf ?? last;
  const profileFor = (symbol: string, bars: CandleBar[]): TrendProfile => {
    const key = `${symbol}\u0000${cutoff}`;
    const cached = cache?.get(key);
    if (cached) return cached;
    const dailyBars = dailySeriesMap?.get(symbol)?.filter((bar) => bar.timestamp <= cutoff);
    const profile = buildTrendProfile({ symbol, timestamp: cutoff, bars: bars.filter((bar) => bar.timestamp <= cutoff), dailyBars });
    cache?.set(key, profile);
    return profile;
  };
  const follower = profileFor(pair.follower, followerBars);
  const leader = profileFor(pair.leader, leaderBars);
  // 关系符号：以最后一根 x（leader 收益）方向近似符号，实际符号在扫描中确定。
  const signApprox: 1 | -1 = beta(pair.y, pair.x) >= 0 ? 1 : -1;
  return computeTrendAdjustment({ follower, leader, side: sideForSign(signApprox) }).adjustment;
}

function buildPairAxes(input: {
  series: ResearchSeries[];
  timestamps: number[];
  minOverlapBars: number;
  maxLagBars: number;
  lookbackBars: number;
  matrix?: ResearchMatrix;
}): { axes: PairAxis[]; diagnostics: PairAxisDiagnostics } {
  const maps = input.matrix ? undefined : new Map(input.series.map((series) => [series.symbol, returnsFor(series)]));
  const symbols = input.matrix ? input.matrix.symbols : [...maps!.keys()].sort();
  const symbolIndex = input.matrix ? new Map(input.matrix.symbols.map((symbol, index) => [symbol, index])) : undefined;
  const axes: PairAxis[] = [];
  const requiredOverlapBars = input.minOverlapBars + input.maxLagBars;
  const rejectedSamples: PairAxisRejectionSample[] = [];
  for (let leaderIndex = 0; leaderIndex < symbols.length; leaderIndex += 1) for (let followerIndex = leaderIndex + 1; followerIndex < symbols.length; followerIndex += 1) {
    const leader = symbols[leaderIndex]!;
    const follower = symbols[followerIndex]!;
    const axisTimestamps: number[] = [];
    const xValues: number[] = [];
    const yValues: number[] = [];
    let leaderValidBars = 0;
    let followerValidBars = 0;
    if (input.matrix) {
      const leaderIndex = symbolIndex!.get(leader)!;
      const followerIndex = symbolIndex!.get(follower)!;
      for (let t = 0; t < input.matrix.width; t += 1) {
        const lo = leaderIndex * input.matrix.width + t;
        const fo = followerIndex * input.matrix.width + t;
        const leaderValid = input.matrix.valid[lo] === 1;
        const followerValid = input.matrix.valid[fo] === 1;
        if (leaderValid) leaderValidBars += 1;
        if (followerValid) followerValidBars += 1;
        if (leaderValid && followerValid) {
          axisTimestamps.push(input.matrix.timestamps[t]!);
          xValues.push(input.matrix.values[lo]!);
          yValues.push(input.matrix.values[fo]!);
        }
      }
    } else {
      const leaderMap = maps!.get(leader)!; const followerMap = maps!.get(follower)!;
      for (const timestamp of input.timestamps) {
        const xv = leaderMap.get(timestamp); const yv = followerMap.get(timestamp);
        if (xv !== undefined) leaderValidBars += 1;
        if (yv !== undefined) followerValidBars += 1;
        if (xv !== undefined && yv !== undefined) { axisTimestamps.push(timestamp); xValues.push(xv); yValues.push(yv); }
      }
    }
    if (axisTimestamps.length < requiredOverlapBars) {
      if (rejectedSamples.length < 20) rejectedSamples.push({ leader, follower, leaderValidBars, followerValidBars, overlapBars: axisTimestamps.length, requiredOverlapBars, reason: 'insufficient_pair_overlap' });
      continue;
    }
    const start = Math.max(0, axisTimestamps.length - input.lookbackBars);
    axes.push({ leader, follower, basis: 'raw', timestamps: axisTimestamps.slice(start), x: Float64Array.from(xValues.slice(start)), y: Float64Array.from(yValues.slice(start)) });
  }
  const samples = axes.map((axis) => axis.timestamps.length);
  const pairCombinationCount = symbols.length * Math.max(0, symbols.length - 1) / 2;
  return {
    axes,
    diagnostics: {
      symbolCount: symbols.length,
      pairCombinationCount,
      pairAxisBuiltCount: axes.length,
      pairAxisRejectedByOverlap: pairCombinationCount - axes.length,
      pairAxisSampleMin: samples.length ? Math.min(...samples) : 0,
      pairAxisSampleMedian: median(samples),
      pairAxisSampleMax: samples.length ? Math.max(...samples) : 0,
      pairAxisRejectedSamples: rejectedSamples,
    },
  };
}

interface AxisSlice {
  axis: PairAxis;
  trainX: Float64Array;
  trainY: Float64Array;
  validationX: Float64Array;
  validationY: Float64Array;
  testX: Float64Array;
  testY: Float64Array;
}

function valuesBetween(axis: PairAxis, predicate: (timestamp: number) => boolean): { x: Float64Array; y: Float64Array } {
  const x: number[] = []; const y: number[] = [];
  for (let i = 0; i < axis.timestamps.length; i += 1) {
    if (predicate(axis.timestamps[i]!)) { x.push(axis.x[i]!); y.push(axis.y[i]!); }
  }
  return { x: Float64Array.from(x), y: Float64Array.from(y) };
}

interface FoldCandidate {
  axis: PairAxis;
  lag: number;
  lagEstimateBars: number;
  trainX: Float64Array;
  trainY: Float64Array;
  validationX: Float64Array;
  validationY: Float64Array;
  testX: Float64Array;
  testY: Float64Array;
  train: Evaluation;
  validation: Evaluation;
  qValue: number;
  permutationP: number;
  fdrPassed: boolean;
  permutationEvaluated: boolean;
  permutationPassed: boolean;
  validationPassed: boolean;
  statisticallyValidated: boolean;
}

function foldCandidateScore(candidate: FoldCandidate, config: ResearchConfig): number {
  const qConfidence = config.fdrQ > 0
    ? clamp(1 - candidate.qValue / config.fdrQ, 0, 1)
    : candidate.qValue === 0 ? 1 : 0;
  const permutationConfidence = candidate.permutationEvaluated
    ? clamp(1 - candidate.permutationP / 0.05, 0, 1)
    : 0;
  return 35 * clamp(candidate.train.edge / 0.1, 0, 1)
    + 30 * clamp(candidate.validation.edge / 0.1, 0, 1)
    + 15 * clamp((candidate.validation.accuracy - 0.5) / 0.2, 0, 1)
    + 10 * clamp(candidate.train.shape, 0, 1)
    + 5 * qConfidence
    + 5 * permutationConfidence;
}

function isBetterFoldCandidate(candidate: FoldCandidate, current: FoldCandidate, config: ResearchConfig): boolean {
  const candidateScore = foldCandidateScore(candidate, config);
  const currentScore = foldCandidateScore(current, config);
  if (candidateScore !== currentScore) return candidateScore > currentScore;
  if (candidate.qValue !== current.qValue) return candidate.qValue < current.qValue;
  return candidate.lag < current.lag;
}

/**
 * 单折训练扫描：每个无序组合扫描正负 lag，全部统计假设进入 FDR
 * 分母；每个组合最终只保留一个由数据推断出的方向和 lag。
 */
function scanFold(input: {
  slices: AxisSlice[];
  config: ResearchConfig;
  seed: number;
  profile?: (stage: string, durationMs: number) => void;
}): { observations: FoldCandidate[]; hypothesisCount: number; fdrPassedCount: number; permutationPassedCount: number; validationPassedCount: number } {
  const rng = createRng(input.seed);
  interface Raw {
    axis: PairAxis;
    lag: number;
    lagEstimateBars: number;
    hypothesisIndex: number;
    trainX: Float64Array;
    trainY: Float64Array;
    validationX: Float64Array;
    validationY: Float64Array;
    testX: Float64Array;
    testY: Float64Array;
    train: Evaluation;
  }
  const raw: Raw[] = [];
  const hypotheses: Array<{ pValue: number; edge: number }> = [];
  const scanStarted = performance.now();
  for (const slice of input.slices) {
    const useFft = slice.trainX.length * input.config.maxLagBars * 2 >= FFT_SCAN_WORK_THRESHOLD
      && input.config.maxLagBars >= 8;
    if (useFft) {
      const correlations = signedLagCorrelations(slice.trainX, slice.trainY, input.config.maxLagBars);
      const hypothesisIndexByLag = new Map<number, number>();
      for (const point of correlations) {
        if (point.signedLag === 0) continue;
        hypothesisIndexByLag.set(point.signedLag, hypotheses.length);
        hypotheses.push({ pValue: point.pValue, edge: point.edge });
      }
      const peakCount = Math.max(4, Math.ceil(Math.sqrt(input.config.maxLagBars * 2)));
      for (const point of shortlistSignedLagCandidates(correlations, peakCount)) {
        const reverse = point.signedLag < 0;
        const lag = Math.abs(point.signedLag);
        const trainX = reverse ? slice.trainY : slice.trainX;
        const trainY = reverse ? slice.trainX : slice.trainY;
        raw.push({
          axis: orientPairAxis(slice.axis, reverse),
          lag,
          lagEstimateBars: Math.abs(point.interpolatedSignedLag),
          hypothesisIndex: hypothesisIndexByLag.get(point.signedLag)!,
          trainX,
          trainY,
          validationX: reverse ? slice.validationY : slice.validationX,
          validationY: reverse ? slice.validationX : slice.validationY,
          testX: reverse ? slice.testY : slice.testX,
          testY: reverse ? slice.testX : slice.testY,
          train: evaluate(trainX, trainY, lag),
        });
      }
    } else {
      for (let lag = 1; lag <= input.config.maxLagBars; lag += 1) {
        const forward = evaluate(slice.trainX, slice.trainY, lag);
        const forwardHypothesisIndex = hypotheses.length;
        hypotheses.push({ pValue: forward.pValue, edge: forward.edge });
        raw.push({
          axis: orientPairAxis(slice.axis, false),
          lag,
          lagEstimateBars: lag,
          hypothesisIndex: forwardHypothesisIndex,
          trainX: slice.trainX,
          trainY: slice.trainY,
          validationX: slice.validationX,
          validationY: slice.validationY,
          testX: slice.testX,
          testY: slice.testY,
          train: forward,
        });
        const reverse = evaluate(slice.trainY, slice.trainX, lag);
        const reverseHypothesisIndex = hypotheses.length;
        hypotheses.push({ pValue: reverse.pValue, edge: reverse.edge });
        raw.push({
          axis: orientPairAxis(slice.axis, true),
          lag,
          lagEstimateBars: lag,
          hypothesisIndex: reverseHypothesisIndex,
          trainX: slice.trainY,
          trainY: slice.trainX,
          validationX: slice.validationY,
          validationY: slice.validationX,
          testX: slice.testY,
          testY: slice.testX,
          train: reverse,
        });
      }
    }
  }
  input.profile?.('pairLagScan', performance.now() - scanStarted);
  const hypothesisCount = hypotheses.length;
  const fdrStarted = performance.now();
  const q = qValues(hypotheses.map((hypothesis) => hypothesis.pValue));
  const assessed: FoldCandidate[] = raw.map((candidate) => {
    const qValue = q[candidate.hypothesisIndex] ?? 1;
    const validLen = candidate.validationX.length;
    const hasValidation = validLen > candidate.lag + MIN_VALIDATION_BARS;
    const validation = hasValidation
      ? evaluate(candidate.validationX, candidate.validationY, candidate.lag)
      : { ...candidate.train, edge: 0, accuracy: 0, shape: 0, lagged: 0, synchronous: 0, pValue: 1 };
    const fdrPassed = candidate.train.edge >= input.config.minLagEdge
      && qValue <= input.config.fdrQ;
    const validationPassed = hasValidation
      && validation.edge >= input.config.minLagEdge
      && validation.sign === candidate.train.sign
      && validation.accuracy >= 0.5;
    return {
      axis: candidate.axis,
      lag: candidate.lag,
      lagEstimateBars: candidate.lagEstimateBars,
      trainX: candidate.trainX,
      trainY: candidate.trainY,
      validationX: candidate.validationX,
      validationY: candidate.validationY,
      testX: candidate.testX,
      testY: candidate.testY,
      train: candidate.train,
      validation,
      qValue,
      permutationP: 1,
      fdrPassed,
      permutationEvaluated: false,
      permutationPassed: false,
      validationPassed,
      statisticallyValidated: false,
    };
  });
  const fdrPassedCount = hypotheses.filter((hypothesis, index) => hypothesis.edge >= input.config.minLagEdge && (q[index] ?? 1) <= input.config.fdrQ).length;
  input.profile?.('fdr', performance.now() - fdrStarted);
  const permutationStarted = performance.now();
  for (const candidate of assessed) {
    if (!candidate.fdrPassed) continue;
    candidate.permutationP = permutationPValue(candidate.trainX, candidate.trainY, candidate.train, input.config.permutations, rng, input.config.maxLagBars);
    candidate.permutationEvaluated = true;
    candidate.permutationPassed = candidate.permutationP <= 0.05;
    candidate.statisticallyValidated = candidate.permutationPassed && candidate.validationPassed;
  }
  const permutationPassedCount = assessed.filter((candidate) => candidate.permutationPassed).length;
  input.profile?.('permutation', performance.now() - permutationStarted);

  // 每个无序组合在每个 fold 同时比较两个 lead 方向和全部 lag，只保留一个
  // 数据推断出的 leader/follower。统计检验只决定 validationStatus/置信度。
  const bestByPair = new Map<string, FoldCandidate>();
  for (const candidate of assessed) {
    const key = pairCombinationKey(candidate.axis.leader, candidate.axis.follower);
    const current = bestByPair.get(key);
    if (!current || isBetterFoldCandidate(candidate, current, input.config)) bestByPair.set(key, candidate);
  }
  const observations = [...bestByPair.values()];
  return {
    observations,
    hypothesisCount,
    fdrPassedCount,
    permutationPassedCount,
    validationPassedCount: assessed.filter((candidate) => candidate.statisticallyValidated).length,
  };
}

export function runResearch(input: {
  series: ResearchSeries[];
  config?: Partial<ResearchConfig>;
  generatedAt?: string;
  seed?: number;
  dataCutoff?: number;
  datasetVersion?: string | null;
  /** Benchmark-only phase sink; never serialized. */
  profile?: (stage: string, durationMs: number) => void;
}): ResearchResult {
  const config = { ...DEFAULT_RESEARCH_CONFIG, ...input.config };
  const seed = input.seed ?? 1;
  const seriesMap = new Map(input.series.map((s) => [s.symbol, s.bars]));
  const dailySeriesMap = new Map(input.series.filter((s) => s.dailyBars?.length).map((s) => [s.symbol, s.dailyBars!]));
  const trendCache = new Map<string, TrendProfile>();
  const timed = <T>(stage: string, operation: () => T): T => {
    const started = performance.now();
    const result = operation();
    input.profile?.(stage, performance.now() - started);
    return result;
  };
  const matrix = timed('matrixBuild', () => buildResearchMatrix(input.series, { lookbackBars: config.lookbackBars, pairLocalLookback: true, dataCutoff: input.dataCutoff, datasetVersion: input.datasetVersion, profile: input.profile }));
  const timestamps = matrix.timestamps;
  const axisBuild = timed('pairAxisBuild', () => buildPairAxes({ series: input.series, timestamps, minOverlapBars: config.minOverlapBars, maxLagBars: config.maxLagBars, lookbackBars: config.lookbackBars, matrix }));
  const { axes } = axisBuild;
  structuredLog({ level: 'info', module: 'researchEngine', stage: 'pair_axes_built', operation: 'research', symbolCount: axisBuild.diagnostics.symbolCount, pairCombinationCount: axisBuild.diagnostics.pairCombinationCount, pairAxisBuiltCount: axisBuild.diagnostics.pairAxisBuiltCount, pairAxisRejectedByOverlap: axisBuild.diagnostics.pairAxisRejectedByOverlap, pairAxisSampleMin: axisBuild.diagnostics.pairAxisSampleMin, pairAxisSampleMedian: axisBuild.diagnostics.pairAxisSampleMedian, pairAxisSampleMax: axisBuild.diagnostics.pairAxisSampleMax, pairAxisRejectedSamples: axisBuild.diagnostics.pairAxisRejectedSamples });

  const slices: AxisSlice[] = [];
  const scanStarted = performance.now();
  for (const axis of axes) {
    const n = axis.x.length;
    const split = Math.max(config.minOverlapBars, Math.floor(n * config.trainRatio));
    slices.push({
      axis,
      trainX: axis.x.slice(0, split),
      trainY: axis.y.slice(0, split),
      validationX: axis.x.slice(split),
      validationY: axis.y.slice(split),
      testX: new Float64Array(0),
      testY: new Float64Array(0),
    });
  }
  input.profile?.('pairLagScan', performance.now() - scanStarted);
  const { observations, hypothesisCount, fdrPassedCount, permutationPassedCount, validationPassedCount } = scanFold({ slices, config, seed, profile: input.profile });
  const rankedPairs: PairResearchResult[] = observations
    .map((candidate) => {
      const trendAdjustment = trendAdjustmentFor(candidate.axis, seriesMap, dailySeriesMap, undefined, trendCache);
      const score = clamp(0.9 * foldCandidateScore(candidate, config) + 10 * clamp((trendAdjustment + 1) / 2, 0, 1), 0, 100);
      const timestamps = candidate.axis.timestamps;
      const first = timestamps[0] ?? 0; const last = timestamps.at(-1) ?? first;
      return {
        pairId: `${candidate.axis.leader}->${candidate.axis.follower}:${candidate.lag}`,
        leader: candidate.axis.leader,
        follower: candidate.axis.follower,
        lagBars: candidate.lag,
        lagEstimateBars: candidate.lagEstimateBars,
        relationSign: candidate.train.sign,
        synchronousCorrelation: candidate.train.synchronous,
        laggedCorrelation: candidate.train.lagged,
        lagEdge: candidate.train.edge,
        directionalAccuracy: candidate.train.accuracy,
        shapeSimilarity: candidate.train.shape,
        trainLagEdge: candidate.train.edge,
        validationLagEdge: candidate.validation.edge,
        validationDirectionalAccuracy: candidate.validation.accuracy,
        pValue: candidate.permutationP,
        fdrQValue: candidate.qValue,
        hypothesisCount,
        permutationCount: config.permutations,
        score,
        validationStatus: candidate.statisticallyValidated ? 'validated' : 'observed',
        statisticallyValidated: candidate.statisticallyValidated,
        returnBasis: 'raw',
        startTimestamp: first,
        endTimestamp: last,
        foldsSelected: candidate.statisticallyValidated ? 1 : 0,
        foldsTotal: 1,
        observedFolds: 1,
        fdrPassedFolds: candidate.fdrPassed ? 1 : 0,
        permutationEvaluatedFolds: candidate.permutationEvaluated ? 1 : 0,
        permutationPassedFolds: candidate.permutationPassed ? 1 : 0,
        validationPassedFolds: candidate.validationPassed ? 1 : 0,
        selectionRate: candidate.statisticallyValidated ? 1 : 0,
        trendAdjustment,
        foldStats: [{
          foldIndex: 0,
          pValue: candidate.train.pValue,
          fdrQValue: candidate.qValue,
          permutationP: candidate.permutationP,
          hypothesisCount,
          fdrPassed: candidate.fdrPassed,
          permutationEvaluated: candidate.permutationEvaluated,
          permutationPassed: candidate.permutationPassed,
          validationPassed: candidate.validationPassed,
          statisticallyValidated: candidate.statisticallyValidated,
        }],
      } satisfies PairResearchResult;
    })
    .sort((a, b) => b.score - a.score || a.pairId.localeCompare(b.pairId));
  const pairs = rankedPairs.slice(0, config.maxPairs);

  return {
    config,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    summary: {
      universeCount: input.series.length,
      eligibleCount: input.series.length,
      pairCount: pairs.length,
      hypothesisCount,
      fdrPassedCount,
      permutationPassedCount,
      validationPassedCount,
      stableCandidateCount: rankedPairs.filter((pair) => pair.statisticallyValidated).length,
      rankedCandidateCount: rankedPairs.length,
      selectedPairCount: pairs.length,
      survivorBias: true,
      ...axisBuild.diagnostics,
    },
    pairs,
    strategyVersion: RESEARCH_STRATEGY_VERSION,
    featureEngineVersion: matrix.frame.featureEngineVersion,
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? null,
    seed,
    trendConfigVersion: TREND_CONFIG_VERSION,
  };
}

interface PairAggregate {
  leader: string;
  follower: string;
  basis: 'raw';
  observedCount: number;
  selectedCount: number;
  fdrPassedCount: number;
  permutationPassedCount: number;
  validationPassedCount: number;
  permutationEvaluatedCount: number;
  lagCounts: Map<number, number>;
  signCounts: Map<1 | -1, number>;
  trainEdges: number[];
  validationEdges: number[];
  testEdges: number[];
  accuracies: number[];
  laggedCorrelations: number[];
  synchronousCorrelations: number[];
  shapes: number[];
  permutationPs: number[];
  qValues: number[];
  hypothesisCounts: number[];
  foldStats: NonNullable<PairResearchResult['foldStats']>;
  selectedLags: number[];
  lagEstimates: number[];
  trendAdjustments: number[];
}

function interquartileRange(values: number[]): number {
  if (values.length < 2) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number): number => {
    const position = (sorted.length - 1) * p;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    if (lower === upper) return sorted[lower]!;
    return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
  };
  return percentile(.75) - percentile(.25);
}

/** 多折滚动前推研究（§7）：training 发现 -> validation 隔离检验 -> test 评估。 */
export function runRollingResearch(input: {
  series: ResearchSeries[];
  config?: Partial<ResearchConfig>;
  options?: RollingResearchOptions;
}): RollingResearchResult {
  const config = { ...DEFAULT_RESEARCH_CONFIG, ...input.config };
  const seed = input.options?.seed ?? 20260801;
  const strategyVersion = input.options?.strategyVersion ?? RESEARCH_STRATEGY_VERSION;
  const folds = Math.max(1, Math.trunc(input.options?.folds ?? DEFAULT_ROLLING_FOLDS));
  const validationRatio = input.options?.validationRatio ?? DEFAULT_ROLLING_VALIDATION_RATIO;
  const rollStepBars = Math.max(1, Math.trunc(input.options?.rollStepBars ?? DEFAULT_ROLL_STEP_BARS));
  const minFoldsRatio = Math.max(0, Math.min(1, input.options?.minFoldsRatio ?? 0.34));
  const useTrend = input.options?.trend ?? true;

  const seriesMap = new Map(input.series.map((s) => [s.symbol, s.bars]));
  const dailySeriesMap = new Map(input.series.filter((s) => s.dailyBars?.length).map((s) => [s.symbol, s.dailyBars!]));
  const trendCache = new Map<string, TrendProfile>();
  // `lookbackBars` is the effective observation window for one research
  // estimate. Rolling folds also need their historical shift and an initial
  // training segment to exist in the matrix; otherwise the default 720-bar
  // window can silently collapse the requested three 14-day folds to one
  // fold. Keep the extra context bounded to the requested folds and let the
  // fold splitter enforce the actual usable count when the stored history is
  // shorter.
  const contextBars = rollingContextBars(config, { folds, rollStepBars });
  const matrix = buildResearchMatrix(input.series, { lookbackBars: contextBars, pairLocalLookback: true, dataCutoff: input.options?.dataCutoff, datasetVersion: input.options?.datasetVersion, profile: input.options?.profile });
  const timestamps = matrix.timestamps;
  const axisStarted = performance.now();
  const axisBuild = buildPairAxes({ series: input.series, timestamps, minOverlapBars: config.minOverlapBars, maxLagBars: config.maxLagBars, lookbackBars: contextBars, matrix });
  const { axes } = axisBuild;
  input.options?.profile?.('pairAxisBuild', performance.now() - axisStarted);
  structuredLog({ level: 'info', module: 'researchEngine', stage: 'pair_axes_built', operation: 'rollingResearch', symbolCount: axisBuild.diagnostics.symbolCount, pairCombinationCount: axisBuild.diagnostics.pairCombinationCount, pairAxisBuiltCount: axisBuild.diagnostics.pairAxisBuiltCount, pairAxisRejectedByOverlap: axisBuild.diagnostics.pairAxisRejectedByOverlap, pairAxisSampleMin: axisBuild.diagnostics.pairAxisSampleMin, pairAxisSampleMedian: axisBuild.diagnostics.pairAxisSampleMedian, pairAxisSampleMax: axisBuild.diagnostics.pairAxisSampleMax, pairAxisRejectedSamples: axisBuild.diagnostics.pairAxisRejectedSamples, dataCutoff: input.options?.dataCutoff ?? null, datasetVersion: input.options?.datasetVersion ?? null, strategyVersion });

  // Matrix keeps the full fetched history so every pair can form its own
  // overlap-local tail. Fold boundaries must use the same bounded context as
  // those axes; using the extra fetch/warmup timestamps can place the first
  // validation boundary exactly at the first axis row and erase training.
  const foldTimestamps = timestamps.slice(-contextBars);
  const n = foldTimestamps.length;
  const minimumTrainLen = config.minOverlapBars + config.maxLagBars;
  const holdoutBudget = n - minimumTrainLen;
  if (holdoutBudget < 2) {
    throw new Error('样本窗不足以支撑滚动折切分：请扩大 lookbackBars 或减小 folds/rollStepBars');
  }
  const desiredTestLen = Math.max(MIN_VALIDATION_BARS * 3, Math.floor(n * 0.2));
  const desiredValidationLen = Math.max(MIN_VALIDATION_BARS * 2, Math.floor(n * validationRatio));
  const desiredHoldoutLen = desiredTestLen + desiredValidationLen;
  // 连续评分首先需要足够的训练样本。窗口较短时按目标比例缩小
  // validation/test，而不是把训练段挤成 0 后静默返回空排行；较短的
  // validation 会自然得到 observed 状态，统计确认不会冒充已通过。
  const validationLen = holdoutBudget >= desiredHoldoutLen
    ? desiredValidationLen
    : Math.max(1, Math.floor(holdoutBudget * desiredValidationLen / desiredHoldoutLen));
  const testLen = holdoutBudget >= desiredHoldoutLen
    ? desiredTestLen
    : Math.max(1, holdoutBudget - validationLen);
  const maxFoldsByContext = Math.floor((n - minimumTrainLen - validationLen - testLen) / rollStepBars) + 1;
  const usableFolds = Math.max(1, Math.min(folds, maxFoldsByContext));

  const foldReports: RollingFold[] = [];
  const byPair = new Map<string, PairAggregate>();
  const rng = createRng(seed);

  for (let k = 0; k < usableFolds; k += 1) {
    const foldSeed = rng.int(0, 0xffffffff);
    const testEndIdx = n - rollStepBars * (usableFolds - 1 - k);
    const testStartIdx = testEndIdx - testLen;
    const validationEndIdx = testStartIdx;
    const validationStartIdx = validationEndIdx - validationLen;
    const trainEndIdx = validationStartIdx;

    const trainT = at(foldTimestamps, trainEndIdx);
    const valT0 = at(foldTimestamps, validationStartIdx);
    const valT1 = at(foldTimestamps, validationEndIdx);
    const testT0 = at(foldTimestamps, testStartIdx);
    const testT1 = at(foldTimestamps, testEndIdx - 1);

    const slices: AxisSlice[] = [];
    for (const axis of axes) {
      const train = valuesBetween(axis, (t) => t < valT0);
      const validation = valuesBetween(axis, (t) => t >= valT0 && t < testT0);
      const test = valuesBetween(axis, (t) => t >= testT0 && t <= testT1);
      if (train.x.length < config.minOverlapBars + config.maxLagBars) continue;
      slices.push({ axis, trainX: train.x, trainY: train.y, validationX: validation.x, validationY: validation.y, testX: test.x, testY: test.y });
    }

    const { observations: foldObservations, hypothesisCount, fdrPassedCount, permutationPassedCount, validationPassedCount } = scanFold({ slices, config, seed: foldSeed, profile: (stage, durationMs) => input.options?.profile?.(`fold${k}.${stage}`, durationMs) });

    foldReports.push({
      foldIndex: k,
      trainStart: at(foldTimestamps, 0),
      trainEnd: trainT,
      validationStart: valT0,
      validationEnd: valT1,
      testStart: testT0,
      testEnd: testT1,
      hypothesisCount,
      fdrPassedCount,
      permutationPassedCount,
      validationPassedCount,
      candidates: validationPassedCount,
      rankedCandidates: foldObservations.length,
      trainValidSamples: slices.reduce((sum, slice) => sum + slice.trainX.length, 0),
      validationValidSamples: slices.reduce((sum, slice) => sum + slice.validationX.length, 0),
      testValidSamples: slices.reduce((sum, slice) => sum + slice.testX.length, 0),
      seed: foldSeed,
    });
    structuredLog({ level: 'info', module: 'researchEngine', stage: 'fold_completed', operation: 'rollingResearch', progress: (k + 1) / usableFolds, foldIndex: k, symbolCount: input.series.length, barCount: n, hypothesisCount, fdrPassedCount, permutationPassedCount, validationPassedCount, datasetVersion: input.options?.datasetVersion ?? null, dataCutoff: input.options?.dataCutoff ?? null, strategyVersion, featureEngineVersion: matrix.frame.featureEngineVersion });

    for (const candidate of foldObservations) {
      const key = `${candidate.axis.leader}->${candidate.axis.follower}`;
      let agg = byPair.get(key);
      if (!agg) {
        agg = { leader: candidate.axis.leader, follower: candidate.axis.follower, basis: candidate.axis.basis, observedCount: 0, selectedCount: 0, fdrPassedCount: 0, permutationPassedCount: 0, validationPassedCount: 0, permutationEvaluatedCount: 0, lagCounts: new Map(), signCounts: new Map(), trainEdges: [], validationEdges: [], testEdges: [], accuracies: [], laggedCorrelations: [], synchronousCorrelations: [], shapes: [], permutationPs: [], qValues: [], hypothesisCounts: [], foldStats: [], selectedLags: [], lagEstimates: [], trendAdjustments: [] };
        byPair.set(key, agg);
      }
      agg.observedCount += 1;
      if (candidate.statisticallyValidated) agg.selectedCount += 1;
      if (candidate.fdrPassed) agg.fdrPassedCount += 1;
      if (candidate.permutationPassed) agg.permutationPassedCount += 1;
      if (candidate.validationPassed) agg.validationPassedCount += 1;
      if (candidate.permutationEvaluated) agg.permutationEvaluatedCount += 1;
      agg.selectedLags.push(candidate.lag);
      agg.lagEstimates.push(candidate.lagEstimateBars);
      agg.lagCounts.set(candidate.lag, (agg.lagCounts.get(candidate.lag) ?? 0) + 1);
      agg.signCounts.set(candidate.train.sign, (agg.signCounts.get(candidate.train.sign) ?? 0) + 1);
      agg.trainEdges.push(candidate.train.edge);
      agg.validationEdges.push(candidate.validation.edge);
      agg.accuracies.push(candidate.validation.accuracy);
      agg.laggedCorrelations.push(candidate.train.lagged);
      agg.synchronousCorrelations.push(candidate.train.synchronous);
      agg.shapes.push(candidate.train.shape);
      agg.permutationPs.push(candidate.permutationP);
      agg.qValues.push(candidate.qValue);
      agg.hypothesisCounts.push(hypothesisCount);
      agg.foldStats.push({
        foldIndex: k,
        pValue: candidate.train.pValue,
        fdrQValue: candidate.qValue,
        permutationP: candidate.permutationP,
        hypothesisCount,
        fdrPassed: candidate.fdrPassed,
        permutationEvaluated: candidate.permutationEvaluated,
        permutationPassed: candidate.permutationPassed,
        validationPassed: candidate.validationPassed,
        statisticallyValidated: candidate.statisticallyValidated,
      });
      if (useTrend) agg.trendAdjustments.push(trendAdjustmentFor(candidate.axis, seriesMap, dailySeriesMap, trainT, trendCache));
      if (candidate.testX.length > candidate.lag + 2) {
        agg.testEdges.push(evaluate(candidate.testX, candidate.testY, candidate.lag).edge);
      }
    }
    input.options?.progress?.((k + 1) / usableFolds);
  }

  const pairs: PairResearchResult[] = [];
  const requiredValidatedFolds = Math.max(1, Math.ceil(usableFolds * minFoldsRatio));
  for (const agg of byPair.values()) {
    const chosenLag = [...agg.lagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
    const majoritySign = [...agg.signCounts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    const lagStability = agg.observedCount ? (agg.lagCounts.get(chosenLag) ?? 0) / agg.observedCount : 0;
    const signConsistency = agg.observedCount ? (agg.signCounts.get(majoritySign) ?? 0) / agg.observedCount : 0;
    const selectionRate = agg.selectedCount / usableFolds;
    const statisticallyValidated = agg.selectedCount >= requiredValidatedFolds;
    const validationStatus: NonNullable<PairResearchResult['validationStatus']> = statisticallyValidated
      ? 'validated'
      : agg.selectedCount > 0 ? 'provisional' : 'observed';

    const axis = axes.find((candidate) => pairCombinationKey(candidate.leader, candidate.follower) === pairCombinationKey(agg.leader, agg.follower));
    const trendAdjustment = useTrend && agg.trendAdjustments.length ? mean(agg.trendAdjustments) : 0;
    const trendBonus = clamp((trendAdjustment + 1) / 2, 0, 1);
    const validationPersistRate = agg.observedCount
      ? agg.validationEdges.filter((e) => e >= config.minLagEdge).length / agg.observedCount : 0;
    const trainEdgeQuality = clamp(median(agg.trainEdges) / 0.1, 0, 1);
    const validationEdgeQuality = clamp(median(agg.validationEdges) / 0.1, 0, 1);
    const accuracyQuality = clamp(((agg.observedCount ? mean(agg.accuracies) : 0) - 0.5) / 0.2, 0, 1);
    const stabilityQuality = validationPersistRate * (0.5 * lagStability + 0.5 * signConsistency);
    const statisticalConfidence = agg.observedCount
      ? 0.4 * (agg.fdrPassedCount / agg.observedCount)
        + 0.3 * (agg.permutationPassedCount / agg.observedCount)
        + 0.3 * selectionRate
      : 0;

    const score = clamp(
      20 * trainEdgeQuality
      + 25 * validationEdgeQuality
      + 15 * accuracyQuality
      + 15 * stabilityQuality
      + 20 * statisticalConfidence
      + 5 * trendBonus,
      0,
      100,
    );

    const rowTimestamps = axis?.timestamps ?? [];
    pairs.push({
      pairId: `${agg.leader}->${agg.follower}:${chosenLag}`,
      leader: agg.leader,
      follower: agg.follower,
      lagBars: chosenLag,
      lagEstimateBars: median(agg.lagEstimates),
      relationSign: majoritySign,
      synchronousCorrelation: mean(agg.synchronousCorrelations),
      laggedCorrelation: mean(agg.laggedCorrelations),
      lagEdge: mean(agg.trainEdges),
      directionalAccuracy: agg.observedCount ? mean(agg.accuracies) : 0,
      shapeSimilarity: mean(agg.shapes),
      trainLagEdge: mean(agg.trainEdges),
      validationLagEdge: mean(agg.validationEdges),
      validationDirectionalAccuracy: agg.observedCount ? mean(agg.accuracies) : 0,
      pValue: mean(agg.permutationPs),
      fdrQValue: mean(agg.qValues),
      hypothesisCount: agg.hypothesisCounts.reduce((sum, count) => sum + count, 0),
      permutationCount: config.permutations,
      score,
      validationStatus,
      statisticallyValidated,
      returnBasis: 'raw',
      startTimestamp: rowTimestamps[0] ?? 0,
      endTimestamp: rowTimestamps.at(-1) ?? 0,
      foldsSelected: agg.selectedCount,
      foldsTotal: usableFolds,
      observedFolds: agg.observedCount,
      fdrPassedFolds: agg.fdrPassedCount,
      permutationEvaluatedFolds: agg.permutationEvaluatedCount,
      permutationPassedFolds: agg.permutationPassedCount,
      validationPassedFolds: agg.validationPassedCount,
      selectionRate,
      lagStability,
      signConsistency,
      bestLagMedian: median(agg.selectedLags),
      bestLagIqr: interquartileRange(agg.selectedLags),
      testLagEdge: agg.testEdges.length ? mean(agg.testEdges) : undefined,
      trendAdjustment,
      foldStats: agg.foldStats,
    });
  }

  // 不允许同一个 {A, B} 组合以 A→B、B→A 两行重复出现。若不同 fold
  // 对方向判断有分歧，保留综合分更高、覆盖 fold 更多的方向。
  const bestDirectionByCombination = new Map<string, PairResearchResult>();
  for (const pair of pairs) {
    const key = pairCombinationKey(pair.leader, pair.follower);
    const current = bestDirectionByCombination.get(key);
    if (!current
      || pair.score > current.score
      || (pair.score === current.score && (pair.observedFolds ?? 0) > (current.observedFolds ?? 0))
      || (pair.score === current.score && (pair.observedFolds ?? 0) === (current.observedFolds ?? 0) && pair.pairId.localeCompare(current.pairId) < 0)) {
      bestDirectionByCombination.set(key, pair);
    }
  }
  const rankedPairs = [...bestDirectionByCombination.values()];
  rankedPairs.sort((a, b) => b.score - a.score
    || Number(b.statisticallyValidated) - Number(a.statisticallyValidated)
    || b.validationLagEdge - a.validationLagEdge
    || a.pairId.localeCompare(b.pairId));
  const topPairs = rankedPairs.slice(0, config.maxPairs);
  const dataCutoff = input.options?.dataCutoff ?? timestamps.at(-1) ?? Date.now();

  return {
    config,
    generatedAt: input.options?.generatedAt ?? new Date().toISOString(),
    rolling: true,
    seed,
    strategyVersion,
    featureEngineVersion: matrix.frame.featureEngineVersion,
    dataCutoff,
    datasetVersion: input.options?.datasetVersion ?? null,
    trendConfigVersion: TREND_CONFIG_VERSION,
    folds: foldReports,
    summary: {
      universeCount: input.series.length,
      eligibleCount: input.series.length,
      pairCount: topPairs.length,
      hypothesisCount: foldReports.reduce((s, f) => s + f.hypothesisCount, 0),
      fdrPassedCount: foldReports.reduce((s, f) => s + f.fdrPassedCount, 0),
      permutationPassedCount: foldReports.reduce((s, f) => s + f.permutationPassedCount, 0),
      validationPassedCount: foldReports.reduce((s, f) => s + f.validationPassedCount, 0),
      stableCandidateCount: rankedPairs.filter((pair) => pair.statisticallyValidated).length,
      rankedCandidateCount: rankedPairs.length,
      selectedPairCount: topPairs.length,
      survivorBias: true,
      ...axisBuild.diagnostics,
    },
    pairs: topPairs,
  };
}
