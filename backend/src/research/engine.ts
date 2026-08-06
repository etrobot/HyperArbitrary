import { createHash } from 'node:crypto';
import {
  DEFAULT_FDR_Q,
  DEFAULT_LOOKBACK_BARS,
  DEFAULT_MAX_LAG_BARS,
  DEFAULT_MIN_OVERLAP_BARS,
  DEFAULT_PERMUTATIONS,
  DEFAULT_ROLLING_FOLDS,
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
import { structuredLog } from '../util/structuredLog.js';

export interface ResearchSeries {
  symbol: string;
  bars: CandleBar[];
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
 * Number of 1h bars needed to build the requested rolling context. A single
 * fold uses the ordinary lookback window; additional folds need one rolling
 * step each plus one extra step so the earliest fold still has a valid
 * training segment.
 */
export function rollingContextBars(config: Pick<ResearchConfig, 'lookbackBars'>, options?: Pick<RollingResearchOptions, 'folds' | 'rollStepBars'>): number {
  const folds = Math.max(1, Math.trunc(options?.folds ?? DEFAULT_ROLLING_FOLDS));
  const rollStepBars = Math.max(1, Math.trunc(options?.rollStepBars ?? 14 * 24));
  return config.lookbackBars + (folds > 1 ? folds * rollStepBars : 0);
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

function copyRange(values: ArrayLike<number>, start: number, end: number): Float64Array<ArrayBufferLike> {
  const result = new Float64Array(Math.max(0, end - start));
  for (let i = start; i < end; i += 1) result[i - start] = values[i]!;
  return result;
}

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

function residualize(values: ArrayLike<number>, factor: ArrayLike<number>): Float64Array {
  const coefficient = beta(values, factor);
  const result = new Float64Array(values.length);
  for (let i = 0; i < values.length; i += 1) result[i] = values[i]! - coefficient * at(factor, i);
  return result;
}

interface PairAxis {
  leader: string;
  follower: string;
  basis: 'raw' | 'residual';
  timestamps: number[];
  x: Float64Array<ArrayBufferLike>;
  y: Float64Array<ArrayBufferLike>;
}

const sideForSign = (sign: 1 | -1): 'long_follower' | 'short_follower' => (sign > 0 ? 'long_follower' : 'short_follower');

function trendAdjustmentFor(pair: PairAxis, seriesMap: Map<string, CandleBar[]>, asOf?: number, cache?: Map<string, TrendProfile>): number {
  const followerBars = seriesMap.get(pair.follower);
  const leaderBars = seriesMap.get(pair.leader);
  const last = pair.timestamps.at(-1);
  if (!followerBars || !leaderBars || !last) return 0;
  const cutoff = asOf ?? last;
  const profileFor = (symbol: string, bars: CandleBar[]): TrendProfile => {
    const key = `${symbol}\u0000${cutoff}`;
    const cached = cache?.get(key);
    if (cached) return cached;
    const profile = buildTrendProfile({ symbol, timestamp: cutoff, bars: bars.filter((bar) => bar.timestamp <= cutoff) });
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
  matrix?: ResearchMatrix;
}): PairAxis[] {
  const maps = input.matrix ? undefined : new Map(input.series.map((series) => [series.symbol, returnsFor(series)]));
  const symbols = input.matrix ? input.matrix.symbols : [...maps!.keys()].sort();
  const btc = maps?.get('BTC');
  const btcIndex = input.matrix?.symbols.indexOf('BTC') ?? -1;
  const timestampIndex = input.matrix ? new Map(input.matrix.timestamps.map((timestamp, index) => [timestamp, index])) : undefined;
  const symbolIndex = input.matrix ? new Map(input.matrix.symbols.map((symbol, index) => [symbol, index])) : undefined;
  const axes: PairAxis[] = [];
  for (const leader of symbols) for (const follower of symbols) {
    if (leader === follower) continue;
    const axisTimestamps: number[] = [];
    const xValues: number[] = [];
    const yValues: number[] = [];
    if (input.matrix) {
      const leaderIndex = symbolIndex!.get(leader)!;
      const followerIndex = symbolIndex!.get(follower)!;
      for (let t = 0; t < input.matrix.width; t += 1) {
        const lo = leaderIndex * input.matrix.width + t;
        const fo = followerIndex * input.matrix.width + t;
        const btcValid = btcIndex < 0 || input.matrix.valid[btcIndex * input.matrix.width + t] === 1;
        if (input.matrix.valid[lo] && input.matrix.valid[fo] && btcValid) {
          axisTimestamps.push(input.matrix.timestamps[t]!);
          xValues.push(input.matrix.values[lo]!);
          yValues.push(input.matrix.values[fo]!);
        }
      }
    } else {
      const leaderMap = maps!.get(leader)!; const followerMap = maps!.get(follower)!;
      for (const timestamp of input.timestamps) {
        const xv = leaderMap.get(timestamp); const yv = followerMap.get(timestamp);
        if (xv !== undefined && yv !== undefined) { axisTimestamps.push(timestamp); xValues.push(xv); yValues.push(yv); }
      }
    }
    if (axisTimestamps.length < input.minOverlapBars + input.maxLagBars) continue;
    let x: Float64Array<ArrayBufferLike> = Float64Array.from(xValues);
    let y: Float64Array<ArrayBufferLike> = Float64Array.from(yValues);
    if ((btc || btcIndex >= 0) && leader !== 'BTC' && follower !== 'BTC') {
      const factor: number[] = [];
      let factorComplete = true;
      for (const timestamp of axisTimestamps) {
        const value = btc
          ? btc.get(timestamp)
          : (() => {
            const ti = timestampIndex!.get(timestamp)!;
            const offset = btcIndex * input.matrix!.width + ti;
            return input.matrix!.valid[offset] ? input.matrix!.values[offset]! : undefined;
          })();
        if (value === undefined) { factorComplete = false; break; }
        factor.push(value);
      }
      if (!factorComplete) continue;
      x = residualize(x, factor); y = residualize(y, factor);
      axes.push({ leader, follower, basis: 'residual', timestamps: axisTimestamps, x, y });
    } else {
      axes.push({ leader, follower, basis: 'raw', timestamps: axisTimestamps, x, y });
    }
  }
  return axes;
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
  train: Evaluation;
  validation: Evaluation;
  qValue: number;
  permutationP: number;
}

/**
 * 单折训练扫描：全方向 × lag 作为 FDR 分母，置换检验后返回候选。
 * 验证窗样本不足或不过关即淘汰，禁止回退训练结果（§6 缺口 4）。
 */
function scanFold(input: {
  slices: AxisSlice[];
  config: ResearchConfig;
  seed: number;
  profile?: (stage: string, durationMs: number) => void;
}): { candidates: FoldCandidate[]; hypothesisCount: number; fdrPassedCount: number; permutationPassedCount: number } {
  const rng = createRng(input.seed);
  interface Raw { slice: AxisSlice; lag: number; train: Evaluation }
  const raw: Raw[] = [];
  const scanStarted = performance.now();
  for (const slice of input.slices) {
    const x = slice.trainX;
    const y = slice.trainY;
    for (let lag = 1; lag <= input.config.maxLagBars; lag += 1) {
      raw.push({ slice, lag, train: evaluate(x, y, lag) });
    }
  }
  input.profile?.('pairLagScan', performance.now() - scanStarted);
  const hypothesisCount = raw.length;
  const fdrStarted = performance.now();
  const q = qValues(raw.map((c) => c.train.pValue));
  const eligible = raw
    .map((c, index) => ({ ...c, qValue: q[index] ?? 1 }))
    .filter((c) => c.train.edge >= input.config.minLagEdge && c.train.accuracy >= 0.5 && c.qValue <= input.config.fdrQ);
  const fdrPassedCount = eligible.length;
  input.profile?.('fdr', performance.now() - fdrStarted);
  const confirmed: Array<Raw & { qValue: number; permutationP: number }> = [];
  const permutationStarted = performance.now();
  for (const c of eligible) {
    const permutationP = permutationPValue(c.slice.trainX, c.slice.trainY, c.train, input.config.permutations, rng, input.config.maxLagBars);
    confirmed.push({ ...c, permutationP });
  }
  const passPerm = confirmed.filter((c) => c.permutationP <= 0.05);
  const permutationPassedCount = passPerm.length;
  input.profile?.('permutation', performance.now() - permutationStarted);
  const candidates: FoldCandidate[] = [];
  for (const c of passPerm) {
    const validLen = c.slice.validationX.length;
    if (validLen <= c.lag + MIN_VALIDATION_BARS) continue; // 验证样本不足 -> 淘汰
    const validation = evaluate(c.slice.validationX, c.slice.validationY, c.lag);
    const valid = validation.edge >= input.config.minLagEdge
      && validation.sign === c.train.sign
      && validation.accuracy >= 0.5;
    if (!valid) continue;
    candidates.push({ axis: c.slice.axis, lag: c.lag, train: c.train, validation, qValue: c.qValue, permutationP: c.permutationP });
  }
  return { candidates, hypothesisCount, fdrPassedCount, permutationPassedCount };
}

function hashOf(value: string): number {
  return Number.parseInt(createHash('sha256').update(value).digest('hex').slice(0, 8), 16);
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
  const trendCache = new Map<string, TrendProfile>();
  const timed = <T>(stage: string, operation: () => T): T => {
    const started = performance.now();
    const result = operation();
    input.profile?.(stage, performance.now() - started);
    return result;
  };
  const matrix = timed('matrixBuild', () => buildResearchMatrix(input.series, { lookbackBars: config.lookbackBars, dataCutoff: input.dataCutoff, datasetVersion: input.datasetVersion, profile: input.profile }));
  const timestamps = matrix.timestamps;
  const axes = timed('pairAxisBuild', () => buildPairAxes({ series: input.series, timestamps, minOverlapBars: config.minOverlapBars, maxLagBars: config.maxLagBars, matrix }));

  type ResearchCandidate = { axis: PairAxis; lag: number; x: ArrayLike<number>; y: ArrayLike<number>; split: number; train: Evaluation; validation: Evaluation };
  const allResults: ResearchCandidate[] = [];
  const scanStarted = performance.now();
  for (const axis of axes) {
    // Convert each pair once. Every lag reuses these contiguous arrays.
    const x = axis.x; const y = axis.y;
    const n = axis.x.length;
    const split = Math.max(config.minOverlapBars, Math.floor(n * config.trainRatio));
    for (let lag = 1; lag <= config.maxLagBars; lag += 1) {
      const train = evaluateTypedRange(x, y, 0, split, lag);
      const validation = n - split > lag + MIN_VALIDATION_BARS
        ? evaluateTypedRange(x, y, split, n, lag)
        : { ...train, edge: 0, accuracy: 0, shape: 0, lagged: 0, synchronous: 0, pValue: 1 };
      allResults.push({ axis, lag, x, y, split, train, validation });
    }
  }
  input.profile?.('pairLagScan', performance.now() - scanStarted);
  const raw = allResults;
  const rng = createRng(seed);
  const fdrStarted = performance.now();
  const q = qValues(allResults.map((candidate) => candidate.train.pValue));
  const eligible = allResults
    .map((candidate, index) => ({ ...candidate, qValue: q[index] ?? 1 }))
    .filter((candidate) => candidate.train.edge >= config.minLagEdge
      && candidate.validation.edge >= config.minLagEdge
      && candidate.validation.sign === candidate.train.sign
      && candidate.validation.accuracy >= 0.5
      && candidate.qValue <= config.fdrQ)
    .sort((a, b) => b.train.edge - a.train.edge)
    .slice(0, Math.max(config.maxPairs * 5, config.maxPairs));
  input.profile?.('fdr', performance.now() - fdrStarted);
  const permutationStarted = performance.now();
  const confirmed = eligible.map((candidate) => {
    return {
      ...candidate,
      permutationP: permutationPValue(copyRange(candidate.x, 0, candidate.split), copyRange(candidate.y, 0, candidate.split), candidate.train, config.permutations, rng, config.maxLagBars),
    };
  });
  input.profile?.('permutation', performance.now() - permutationStarted);
  const pairs: PairResearchResult[] = confirmed
    .map((candidate) => {
      const trendAdjustment = trendAdjustmentFor(candidate.axis, seriesMap, undefined, trendCache);
      const score = clamp(0, 100,
        35 * Math.max(0, candidate.train.edge) + 25 * Math.max(0, candidate.validation.edge)
        + 20 * candidate.validation.accuracy + 20 * candidate.train.shape
        + 10 * clamp((trendAdjustment + 1) / 2, 0, 1));
      const timestamps = candidate.axis.timestamps;
      const first = timestamps[0] ?? 0; const last = timestamps.at(-1) ?? first;
      return {
        pairId: `${candidate.axis.leader}->${candidate.axis.follower}:${candidate.lag}`,
        leader: candidate.axis.leader,
        follower: candidate.axis.follower,
        lagBars: candidate.lag,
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
        hypothesisCount: raw.length,
        permutationCount: config.permutations,
        score,
        returnBasis: candidate.axis.basis,
        startTimestamp: first,
        endTimestamp: last,
        trendAdjustment,
      } satisfies PairResearchResult;
    })
    .filter((pair) => pair.pValue <= 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, config.maxPairs);

  return {
    config,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    summary: {
      universeCount: input.series.length,
      eligibleCount: input.series.length,
      pairCount: pairs.length,
      hypothesisCount: raw.length,
      fdrPassedCount: allResults.filter((_candidate, index) => (q[index] ?? 1) <= config.fdrQ).length,
      permutationPassedCount: confirmed.filter((candidate) => candidate.permutationP <= 0.05).length,
      stableCandidateCount: pairs.length,
      survivorBias: true,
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
  basis: 'raw' | 'residual';
  selectedCount: number;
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
  const strategyVersion = input.options?.strategyVersion ?? 'lead-lag-rolling-v1';
  const folds = Math.max(1, Math.trunc(input.options?.folds ?? DEFAULT_ROLLING_FOLDS));
  const validationRatio = input.options?.validationRatio ?? DEFAULT_ROLLING_VALIDATION_RATIO;
  const rollStepBars = Math.max(1, Math.trunc(input.options?.rollStepBars ?? 14 * 24));
  const minFoldsRatio = Math.max(0, Math.min(1, input.options?.minFoldsRatio ?? 0.34));
  const useTrend = input.options?.trend ?? true;

  const seriesMap = new Map(input.series.map((s) => [s.symbol, s.bars]));
  const trendCache = new Map<string, TrendProfile>();
  // `lookbackBars` is the effective observation window for one research
  // estimate. Rolling folds also need their historical shift and an initial
  // training segment to exist in the matrix; otherwise the default 720-bar
  // window can silently collapse the requested three 14-day folds to one
  // fold. Keep the extra context bounded to the requested folds and let the
  // fold splitter enforce the actual usable count when the stored history is
  // shorter.
  const contextBars = rollingContextBars(config, { folds, rollStepBars });
  const matrix = buildResearchMatrix(input.series, { lookbackBars: contextBars, dataCutoff: input.options?.dataCutoff, datasetVersion: input.options?.datasetVersion, profile: input.options?.profile });
  const timestamps = matrix.timestamps;
  const axisStarted = performance.now();
  const axes = buildPairAxes({ series: input.series, timestamps, minOverlapBars: config.minOverlapBars, maxLagBars: config.maxLagBars, matrix });
  input.options?.profile?.('pairAxisBuild', performance.now() - axisStarted);

  const n = timestamps.length;
  const testLen = Math.max(MIN_VALIDATION_BARS * 3, Math.floor(n * 0.2));
  const validationLen = Math.max(MIN_VALIDATION_BARS * 2, Math.floor(n * validationRatio));
  const usableFolds = Math.max(1, Math.min(folds, Math.max(1, Math.floor((n - testLen) / rollStepBars))));
  if (usableFolds <= 0 || testLen >= n) {
    throw new Error('样本窗不足以支撑滚动折切分：请扩大 lookbackBars 或减小 folds/rollStepBars');
  }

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

    const trainT = at(timestamps, trainEndIdx);
    const valT0 = at(timestamps, validationStartIdx);
    const valT1 = at(timestamps, validationEndIdx);
    const testT0 = at(timestamps, testStartIdx);
    const testT1 = at(timestamps, testEndIdx - 1);

    const slices: AxisSlice[] = [];
    for (const axis of axes) {
      const train = valuesBetween(axis, (t) => t < valT0);
      const validation = valuesBetween(axis, (t) => t >= valT0 && t < testT0);
      const test = valuesBetween(axis, (t) => t >= testT0 && t <= testT1);
      if (train.x.length < config.minOverlapBars + config.maxLagBars) continue;
      slices.push({ axis, trainX: train.x, trainY: train.y, validationX: validation.x, validationY: validation.y, testX: test.x, testY: test.y });
    }

    const { candidates: foldCandidates, hypothesisCount, fdrPassedCount, permutationPassedCount } = scanFold({ slices, config, seed: foldSeed, profile: (stage, durationMs) => input.options?.profile?.(`fold${k}.${stage}`, durationMs) });

    foldReports.push({
      foldIndex: k,
      trainStart: at(timestamps, 0),
      trainEnd: trainT,
      validationStart: valT0,
      validationEnd: valT1,
      testStart: testT0,
      testEnd: testT1,
      hypothesisCount,
      fdrPassedCount,
      permutationPassedCount,
      candidates: foldCandidates.length,
      trainValidSamples: slices.reduce((sum, slice) => sum + slice.trainX.length, 0),
      validationValidSamples: slices.reduce((sum, slice) => sum + slice.validationX.length, 0),
      testValidSamples: slices.reduce((sum, slice) => sum + slice.testX.length, 0),
      seed: foldSeed,
    });
    structuredLog({ level: 'info', module: 'researchEngine', stage: 'fold_completed', operation: 'rollingResearch', progress: (k + 1) / usableFolds, foldIndex: k, symbolCount: input.series.length, barCount: n, hypothesisCount, fdrPassedCount, permutationPassedCount, datasetVersion: input.options?.datasetVersion ?? null, dataCutoff: input.options?.dataCutoff ?? null, strategyVersion, featureEngineVersion: matrix.frame.featureEngineVersion });

    // 每对配对每折只取「训练 edge 最高」的那条 lag 作为该折的代表，
    // 避免同一折内多条 lag 都入选导致 lag 计数被重复计入（§7.3）。
    const bestPerPair = new Map<string, FoldCandidate>();
    for (const candidate of foldCandidates) {
      const key = `${candidate.axis.leader}->${candidate.axis.follower}`;
      const existing = bestPerPair.get(key);
      if (!existing || candidate.train.edge > existing.train.edge) bestPerPair.set(key, candidate);
    }
    for (const candidate of bestPerPair.values()) {
      const key = `${candidate.axis.leader}->${candidate.axis.follower}`;
      let agg = byPair.get(key);
      if (!agg) {
        agg = { leader: candidate.axis.leader, follower: candidate.axis.follower, basis: candidate.axis.basis, selectedCount: 0, lagCounts: new Map(), signCounts: new Map(), trainEdges: [], validationEdges: [], testEdges: [], accuracies: [], laggedCorrelations: [], synchronousCorrelations: [], shapes: [], permutationPs: [], qValues: [], hypothesisCounts: [], foldStats: [], selectedLags: [], trendAdjustments: [] };
        byPair.set(key, agg);
      }
      agg.selectedCount += 1;
      agg.selectedLags.push(candidate.lag);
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
      agg.foldStats.push({ foldIndex: k, pValue: candidate.train.pValue, fdrQValue: candidate.qValue, permutationP: candidate.permutationP, hypothesisCount });
      if (useTrend) agg.trendAdjustments.push(trendAdjustmentFor(candidate.axis, seriesMap, trainT, trendCache));
      const slice = slices.find((s) => s.axis === candidate.axis);
      if (slice && slice.testX.length > candidate.lag + 2) {
        agg.testEdges.push(evaluate(slice.testX, slice.testY, candidate.lag).edge);
      }
    }
    input.options?.progress?.((k + 1) / usableFolds);
  }

  const pairs: PairResearchResult[] = [];
  for (const agg of byPair.values()) {
    if (agg.selectedCount < Math.ceil(usableFolds * minFoldsRatio)) continue;
    const chosenLag = [...agg.lagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
    const majoritySign = [...agg.signCounts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    const lagStability = agg.selectedCount ? (agg.lagCounts.get(chosenLag) ?? 0) / agg.selectedCount : 0;
    const signConsistency = agg.selectedCount ? (agg.signCounts.get(majoritySign) ?? 0) / agg.selectedCount : 0;
    const selectionRate = agg.selectedCount / usableFolds;

    const axis = axes.find((a) => a.leader === agg.leader && a.follower === agg.follower);
    const trendAdjustment = useTrend && axis !== undefined ? mean(agg.trendAdjustments) : 0;
    const trendBonus = clamp((trendAdjustment + 1) / 2, 0, 1);
    const validationPersistRate = agg.selectedCount
      ? agg.validationEdges.filter((e) => e >= config.minLagEdge).length / agg.selectedCount : 0;

    const score = clamp(0, 100,
      25 * clamp(median(agg.trainEdges) / 0.1, 0, 1)
      + 25 * (0.4 * validationPersistRate + 0.3 * lagStability + 0.3 * signConsistency)
      + 15 * selectionRate
      + 15 * (agg.selectedCount ? mean(agg.accuracies) : 0)
      + 10 * trendBonus);

    const rowTimestamps = axis?.timestamps ?? [];
    pairs.push({
      pairId: `${agg.leader}->${agg.follower}:${chosenLag}`,
      leader: agg.leader,
      follower: agg.follower,
      lagBars: chosenLag,
      relationSign: majoritySign,
      synchronousCorrelation: mean(agg.synchronousCorrelations),
      laggedCorrelation: mean(agg.laggedCorrelations),
      lagEdge: mean(agg.trainEdges),
      directionalAccuracy: agg.selectedCount ? mean(agg.accuracies) : 0,
      shapeSimilarity: mean(agg.shapes),
      trainLagEdge: mean(agg.trainEdges),
      validationLagEdge: mean(agg.validationEdges),
      validationDirectionalAccuracy: agg.selectedCount ? mean(agg.accuracies) : 0,
      pValue: mean(agg.permutationPs),
      fdrQValue: mean(agg.qValues),
      hypothesisCount: agg.hypothesisCounts.reduce((sum, count) => sum + count, 0),
      permutationCount: config.permutations,
      score,
      returnBasis: agg.basis,
      startTimestamp: rowTimestamps[0] ?? 0,
      endTimestamp: rowTimestamps.at(-1) ?? 0,
      foldsSelected: agg.selectedCount,
      foldsTotal: usableFolds,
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

  pairs.sort((a, b) => b.score - a.score);
  const topPairs = pairs.slice(0, config.maxPairs);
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
      stableCandidateCount: topPairs.length,
      survivorBias: true,
    },
    pairs: topPairs,
  };
}

export { hashOf };
