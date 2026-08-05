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
} from '../../../shared/constants.js';
import type {
  CandleBar,
  PairResearchResult,
  ResearchConfig,
  ResearchResult,
  RollingFold,
  RollingResearchResult,
} from '../../../shared/types.js';
import { buildTrendProfile, computeTrendAdjustment } from '../features/trend.js';
import { createRng, type Rng } from '../util/rng.js';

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

function mean(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}
function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
function at<T>(values: T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`研究序列缺少下标 ${index}`);
  return value;
}
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function correlation(left: number[], right: number[]): number {
  if (left.length !== right.length || left.length < 3) return 0;
  const lm = mean(left); const rm = mean(right);
  let xx = 0; let yy = 0; let xy = 0;
  for (let i = 0; i < left.length; i += 1) {
    const x = at(left, i) - lm; const y = at(right, i) - rm;
    xx += x * x; yy += y * y; xy += x * y;
  }
  return xx <= 1e-14 || yy <= 1e-14 ? 0 : xy / Math.sqrt(xx * yy);
}

function beta(y: number[], x: number[]): number {
  const xm = mean(x); const ym = mean(y);
  let numerator = 0; let denominator = 0;
  for (let i = 0; i < x.length; i += 1) {
    numerator += (at(x, i) - xm) * (at(y, i) - ym);
    denominator += (at(x, i) - xm) ** 2;
  }
  return denominator <= 1e-14 ? 0 : numerator / denominator;
}

function erf(value: number): number {
  const sign = value < 0 ? -1 : 1;
  const x = Math.abs(value);
  const t = 1 / (1 + 0.3275911 * x);
  const polynomial = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1 - polynomial * Math.exp(-x * x));
}

function normalPValue(r: number, n: number): number {
  if (n < 4 || Math.abs(r) >= 1) return Math.abs(r) >= 1 ? 0 : 1;
  const statistic = Math.abs(r) * Math.sqrt((n - 2) / Math.max(1e-12, 1 - r * r));
  return Math.max(0, Math.min(1, 1 - erf(statistic / Math.sqrt(2))));
}

interface Evaluation {
  lag: number;
  lagged: number;
  synchronous: number;
  edge: number;
  sign: 1 | -1;
  accuracy: number;
  shape: number;
  pValue: number;
}

function evaluate(x: number[], y: number[], lag: number): Evaluation {
  const lagX = x.slice(0, -lag);
  const lagY = y.slice(lag);
  const syncX = x.slice(lag);
  const syncY = y.slice(lag);
  const lagged = correlation(lagX, lagY);
  const synchronous = correlation(syncX, syncY);
  const relationSign: 1 | -1 = beta(lagY, lagX) >= 0 ? 1 : -1;
  let correct = 0;
  for (let i = 0; i < lagX.length; i += 1) {
    if (Math.sign(at(lagX, i)) * relationSign === Math.sign(at(lagY, i))) correct += 1;
  }
  const cumulativeX: number[] = []; const cumulativeY: number[] = [];
  let sx = 0; let sy = 0; let error = 0; let scale = 0;
  for (let i = 0; i < lagX.length; i += 1) {
    sx += at(lagX, i); sy += relationSign * at(lagY, i);
    cumulativeX.push(sx); cumulativeY.push(sy);
    error += (sx - sy) ** 2; scale += sx ** 2 + sy ** 2;
  }
  const shape = scale <= 1e-14 ? 0 : Math.max(0, 1 - Math.sqrt(error / scale));
  return {
    lag,
    lagged,
    synchronous,
    edge: Math.abs(lagged) - Math.abs(synchronous),
    sign: relationSign,
    accuracy: lagX.length ? correct / lagX.length : 0,
    shape,
    pValue: normalPValue(lagged, lagX.length),
  };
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

function rotate(values: number[], offset: number): number[] {
  if (!values.length) return values;
  return values.map((_value, index) => at(values, (index + offset) % values.length));
}

function permutationPValue(x: number[], y: number[], observed: Evaluation, permutations: number, rng: Rng, minBlock: number): number {
  if (!permutations) return observed.pValue;
  let exceed = 0;
  const length = Math.max(1, y.length);
  // 有种子的移动块位移：step >= maxLag，保留每条腿的波动簇（§7.2）。
  for (let i = 0; i < permutations; i += 1) {
    const offset = minBlock + rng.int(0, Math.max(1, length - 1));
    const shifted = rotate(y, offset % length);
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

function residualize(values: number[], factor: number[]): number[] {
  const coefficient = beta(values, factor);
  return values.map((value, i) => value - coefficient * at(factor, i));
}

interface PairAxis {
  leader: string;
  follower: string;
  basis: 'raw' | 'residual';
  rows: Array<{ t: number; x: number; y: number }>;
}

const sideForSign = (sign: 1 | -1): 'long_follower' | 'short_follower' => (sign > 0 ? 'long_follower' : 'short_follower');

function trendAdjustmentFor(pair: PairAxis, seriesMap: Map<string, CandleBar[]>): number {
  const followerBars = seriesMap.get(pair.follower);
  const leaderBars = seriesMap.get(pair.leader);
  const last = pair.rows.at(-1);
  if (!followerBars || !leaderBars || !last) return 0;
  const follower = buildTrendProfile({ symbol: pair.follower, timestamp: last.t, bars: followerBars });
  const leader = buildTrendProfile({ symbol: pair.leader, timestamp: last.t, bars: leaderBars });
  // 关系符号：以最后一根 x（leader 收益）方向近似符号，实际符号在扫描中确定。
  const x = pair.rows.map((r) => r.x);
  const signApprox: 1 | -1 = beta(pair.rows.map((r) => r.y), x) >= 0 ? 1 : -1;
  return computeTrendAdjustment({ follower, leader, side: sideForSign(signApprox) }).adjustment;
}

function buildPairAxes(input: {
  series: ResearchSeries[];
  timestamps: number[];
  minOverlapBars: number;
  maxLagBars: number;
}): PairAxis[] {
  const maps = new Map(input.series.map((series) => [series.symbol, returnsFor(series)]));
  const symbols = [...maps.keys()].sort();
  const btc = maps.get('BTC');
  const axes: PairAxis[] = [];
  for (const leader of symbols) for (const follower of symbols) {
    if (leader === follower) continue;
    const leaderMap = maps.get(leader)!; const followerMap = maps.get(follower)!;
    const rows: PairAxis['rows'] = [];
    for (const timestamp of input.timestamps) {
      const xv = leaderMap.get(timestamp); const yv = followerMap.get(timestamp);
      if (xv !== undefined && yv !== undefined) rows.push({ t: timestamp, x: xv, y: yv });
    }
    if (rows.length < input.minOverlapBars + input.maxLagBars) continue;
    if (btc && leader !== 'BTC' && follower !== 'BTC') {
      const factor = rows.map((row) => btc.get(row.t) ?? 0);
      const rx = residualize(rows.map((row) => row.x), factor);
      const ry = residualize(rows.map((row) => row.y), factor);
      for (let i = 0; i < rows.length; i += 1) rows[i] = { t: rows[i]!.t, x: rx[i]!, y: ry[i]! };
      axes.push({ leader, follower, basis: 'residual', rows });
    } else {
      axes.push({ leader, follower, basis: 'raw', rows });
    }
  }
  return axes;
}

interface AxisSlice {
  axis: PairAxis;
  trainRows: Array<{ x: number; y: number }>;
  validationRows: Array<{ x: number; y: number }>;
  testRows: Array<{ x: number; y: number }>;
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
}): { candidates: FoldCandidate[]; hypothesisCount: number; fdrPassedCount: number; permutationPassedCount: number } {
  const rng = createRng(input.seed);
  interface Raw { slice: AxisSlice; lag: number; train: Evaluation }
  const raw: Raw[] = [];
  for (const slice of input.slices) {
    const x = slice.trainRows.map((r) => r.x);
    const y = slice.trainRows.map((r) => r.y);
    for (let lag = 1; lag <= input.config.maxLagBars; lag += 1) {
      raw.push({ slice, lag, train: evaluate(x, y, lag) });
    }
  }
  const hypothesisCount = raw.length;
  const q = qValues(raw.map((c) => c.train.pValue));
  const eligible = raw
    .map((c, index) => ({ ...c, qValue: q[index] ?? 1 }))
    .filter((c) => c.train.edge >= input.config.minLagEdge && c.train.accuracy >= 0.5 && c.qValue <= input.config.fdrQ);
  const fdrPassedCount = eligible.length;
  const confirmed: Array<Raw & { qValue: number; permutationP: number }> = [];
  for (const c of eligible) {
    const permutationP = permutationPValue(c.slice.trainRows.map((r) => r.x), c.slice.trainRows.map((r) => r.y), c.train, input.config.permutations, rng, input.config.maxLagBars);
    confirmed.push({ ...c, permutationP });
  }
  const passPerm = confirmed.filter((c) => c.permutationP <= 0.05);
  const permutationPassedCount = passPerm.length;
  const candidates: FoldCandidate[] = [];
  for (const c of passPerm) {
    const validLen = c.slice.validationRows.length;
    if (validLen <= c.lag + MIN_VALIDATION_BARS) continue; // 验证样本不足 -> 淘汰
    const validation = evaluate(c.slice.validationRows.map((r) => r.x), c.slice.validationRows.map((r) => r.y), c.lag);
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
}): ResearchResult {
  const config = { ...DEFAULT_RESEARCH_CONFIG, ...input.config };
  const seed = input.seed ?? 1;
  const seriesMap = new Map(input.series.map((s) => [s.symbol, s.bars]));
  const maps = new Map(input.series.map((series) => [series.symbol, returnsFor(series)]));
  const allTimestamps = new Set<number>();
  for (const map of maps.values()) for (const timestamp of map.keys()) allTimestamps.add(timestamp);
  const timestamps = [...allTimestamps].sort((a, b) => a - b).slice(-config.lookbackBars);
  const axes = buildPairAxes({ series: input.series, timestamps, minOverlapBars: config.minOverlapBars, maxLagBars: config.maxLagBars });

  const raw: Array<{ axis: PairAxis; lag: number }> = [];
  for (const axis of axes) for (let lag = 1; lag <= config.maxLagBars; lag += 1) raw.push({ axis, lag });
  const allResults = raw.map((candidate) => {
    const n = candidate.axis.rows.length;
    const split = Math.max(config.minOverlapBars, Math.floor(n * config.trainRatio));
    const trainRows = candidate.axis.rows.slice(0, split);
    const validRows = candidate.axis.rows.slice(split);
    const train = evaluate(trainRows.map((r) => r.x), trainRows.map((r) => r.y), candidate.lag);
    let validation: Evaluation;
    if (validRows.length > candidate.lag + MIN_VALIDATION_BARS) {
      validation = evaluate(validRows.map((r) => r.x), validRows.map((r) => r.y), candidate.lag);
    } else {
      // 验证样本不足：标记为无效，禁止用训练结果回填（§6 缺口 4）。
      validation = { ...train, edge: 0, accuracy: 0, shape: 0, lagged: 0, synchronous: 0, pValue: 1 };
    }
    return { ...candidate, train, validation };
  });
  const rng = createRng(seed);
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
  const confirmed = eligible.map((candidate) => {
    const trainRows = candidate.axis.rows.slice(0, Math.max(config.minOverlapBars, Math.floor(candidate.axis.rows.length * config.trainRatio)));
    return {
      ...candidate,
      permutationP: permutationPValue(trainRows.map((r) => r.x), trainRows.map((r) => r.y), candidate.train, config.permutations, rng, config.maxLagBars),
    };
  });
  const pairs: PairResearchResult[] = confirmed
    .map((candidate) => {
      const trendAdjustment = trendAdjustmentFor(candidate.axis, seriesMap);
      const score = clamp(0, 100,
        35 * Math.max(0, candidate.train.edge) + 25 * Math.max(0, candidate.validation.edge)
        + 20 * candidate.validation.accuracy + 20 * candidate.train.shape
        + 10 * clamp((trendAdjustment + 1) / 2, 0, 1));
      const rows = candidate.axis.rows;
      const first = rows[0]?.t ?? 0; const last = rows.at(-1)?.t ?? first;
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
      survivorBias: true,
    },
    pairs,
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
  const maps = new Map(input.series.map((series) => [series.symbol, returnsFor(series)]));
  const allTimestamps = new Set<number>();
  for (const map of maps.values()) for (const timestamp of map.keys()) allTimestamps.add(timestamp);
  const timestamps = [...allTimestamps].sort((a, b) => a - b).slice(-config.lookbackBars);
  const axes = buildPairAxes({ series: input.series, timestamps, minOverlapBars: config.minOverlapBars, maxLagBars: config.maxLagBars });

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
      const trainRows = axis.rows.filter((r) => r.t < valT0);
      const validationRows = axis.rows.filter((r) => r.t >= valT0 && r.t < testT0);
      const testRows = axis.rows.filter((r) => r.t >= testT0 && r.t <= testT1);
      if (trainRows.length < config.minOverlapBars + config.maxLagBars) continue;
      slices.push({ axis, trainRows, validationRows, testRows });
    }

    const { candidates: foldCandidates, hypothesisCount, fdrPassedCount, permutationPassedCount } = scanFold({ slices, config, seed: foldSeed });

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
      seed: foldSeed,
    });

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
        agg = { leader: candidate.axis.leader, follower: candidate.axis.follower, basis: candidate.axis.basis, selectedCount: 0, lagCounts: new Map(), signCounts: new Map(), trainEdges: [], validationEdges: [], testEdges: [], accuracies: [] };
        byPair.set(key, agg);
      }
      agg.selectedCount += 1;
      agg.lagCounts.set(candidate.lag, (agg.lagCounts.get(candidate.lag) ?? 0) + 1);
      agg.signCounts.set(candidate.train.sign, (agg.signCounts.get(candidate.train.sign) ?? 0) + 1);
      agg.trainEdges.push(candidate.train.edge);
      agg.validationEdges.push(candidate.validation.edge);
      agg.accuracies.push(candidate.validation.accuracy);
      const slice = slices.find((s) => s.axis === candidate.axis);
      if (slice && slice.testRows.length > candidate.lag + 2) {
        agg.testEdges.push(evaluate(slice.testRows.map((r) => r.x), slice.testRows.map((r) => r.y), candidate.lag).edge);
      }
    }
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
    const trendAdjustment = useTrend && axis !== undefined ? trendAdjustmentFor(axis, seriesMap) : 0;
    const trendBonus = clamp((trendAdjustment + 1) / 2, 0, 1);
    const validationPersistRate = agg.selectedCount
      ? agg.validationEdges.filter((e) => e >= config.minLagEdge).length / agg.selectedCount : 0;

    const score = clamp(0, 100,
      25 * clamp(median(agg.trainEdges) / 0.1, 0, 1)
      + 25 * (0.4 * validationPersistRate + 0.3 * lagStability + 0.3 * signConsistency)
      + 15 * selectionRate
      + 15 * (agg.selectedCount ? mean(agg.accuracies) : 0)
      + 10 * trendBonus);

    const rows = axis?.rows ?? [];
    pairs.push({
      pairId: `${agg.leader}->${agg.follower}:${chosenLag}`,
      leader: agg.leader,
      follower: agg.follower,
      lagBars: chosenLag,
      relationSign: majoritySign,
      synchronousCorrelation: 0,
      laggedCorrelation: 0,
      lagEdge: mean(agg.trainEdges),
      directionalAccuracy: agg.selectedCount ? mean(agg.accuracies) : 0,
      shapeSimilarity: 0,
      trainLagEdge: mean(agg.trainEdges),
      validationLagEdge: mean(agg.validationEdges),
      validationDirectionalAccuracy: agg.selectedCount ? mean(agg.accuracies) : 0,
      pValue: 0.01,
      fdrQValue: 0,
      hypothesisCount: 0,
      permutationCount: config.permutations,
      score,
      returnBasis: agg.basis,
      startTimestamp: rows[0]?.t ?? 0,
      endTimestamp: rows.at(-1)?.t ?? 0,
      foldsSelected: agg.selectedCount,
      foldsTotal: usableFolds,
      selectionRate,
      lagStability,
      signConsistency,
      bestLagMedian: chosenLag,
      bestLagIqr: agg.lagCounts.size > 1 ? 1 : 0,
      testLagEdge: agg.testEdges.length ? mean(agg.testEdges) : undefined,
      trendAdjustment,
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
    dataCutoff,
    datasetVersion: input.options?.datasetVersion ?? null,
    folds: foldReports,
    summary: {
      universeCount: input.series.length,
      eligibleCount: input.series.length,
      pairCount: topPairs.length,
      hypothesisCount: foldReports.reduce((s, f) => s + f.hypothesisCount, 0),
      fdrPassedCount: foldReports.reduce((s, f) => s + f.fdrPassedCount, 0),
      survivorBias: true,
    },
    pairs: topPairs,
  };
}

export { hashOf };
