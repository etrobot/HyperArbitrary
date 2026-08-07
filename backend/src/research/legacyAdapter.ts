/**
 * Small, allocation-heavy reference implementation used only by equivalence
 * tests. It mirrors the current unordered-combination semantics with ordinary
 * arrays and is never used by the production API.
 */
import { MIN_VALIDATION_BARS } from '../../../shared/constants.js';
import type { ResearchConfig } from '../../../shared/types.js';
import type { ResearchSeries } from './engine.js';

interface LegacyEvaluation {
  lagged: number;
  synchronous: number;
  edge: number;
  sign: 1 | -1;
  accuracy: number;
  shape: number;
  pValue: number;
}

export interface LegacyResearchComparable {
  pairId: string;
  leader: string;
  follower: string;
  lag: number;
  sign: 1 | -1;
  lagged: number;
  synchronous: number;
  edge: number;
  accuracy: number;
  shape: number;
  pValue: number;
  qValue: number;
}

function correlation(left: number[], right: number[]): number {
  if (left.length !== right.length || left.length < 3) return 0;
  const lm = left.reduce((s, v) => s + v, 0) / left.length;
  const rm = right.reduce((s, v) => s + v, 0) / right.length;
  let xx = 0; let yy = 0; let xy = 0;
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i]! - lm; const y = right[i]! - rm;
    xx += x * x; yy += y * y; xy += x * y;
  }
  return xx <= 1e-14 || yy <= 1e-14 ? 0 : xy / Math.sqrt(xx * yy);
}

function normalPValue(r: number, n: number): number {
  if (n < 4 || Math.abs(r) >= 1) return Math.abs(r) >= 1 ? 0 : 1;
  const statistic = Math.abs(r) * Math.sqrt((n - 2) / Math.max(1e-12, 1 - r * r));
  const x = statistic / Math.sqrt(2);
  const t = 1 / (1 + 0.3275911 * x);
  const polynomial = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = 1 - polynomial * Math.exp(-x * x);
  return Math.max(0, Math.min(1, 1 - erf));
}

function evaluate(x: number[], y: number[], lag: number): LegacyEvaluation {
  const lagX = x.slice(0, -lag); const lagY = y.slice(lag);
  const syncX = x.slice(lag); const syncY = y.slice(lag);
  const lagged = correlation(lagX, lagY); const synchronous = correlation(syncX, syncY);
  const xm = lagX.reduce((s, v) => s + v, 0) / Math.max(1, lagX.length);
  const ym = lagY.reduce((s, v) => s + v, 0) / Math.max(1, lagY.length);
  let numerator = 0; let denominator = 0;
  for (let i = 0; i < lagX.length; i += 1) {
    numerator += (lagX[i]! - xm) * (lagY[i]! - ym);
    denominator += (lagX[i]! - xm) ** 2;
  }
  const sign: 1 | -1 = denominator <= 1e-14 || numerator / denominator >= 0 ? 1 : -1;
  let correct = 0; let sx = 0; let sy = 0; let error = 0; let scale = 0;
  for (let i = 0; i < lagX.length; i += 1) {
    if (Math.sign(lagX[i]!) * sign === Math.sign(lagY[i]!)) correct += 1;
    sx += lagX[i]!; sy += sign * lagY[i]!;
    error += (sx - sy) ** 2; scale += sx ** 2 + sy ** 2;
  }
  return { lagged, synchronous, edge: Math.abs(lagged) - Math.abs(synchronous), sign, accuracy: lagX.length ? correct / lagX.length : 0, shape: scale <= 1e-14 ? 0 : Math.max(0, 1 - Math.sqrt(error / scale)), pValue: normalPValue(lagged, lagX.length) };
}

function returnsFor(series: ResearchSeries, cutoff?: number): Map<number, number> {
  const bars = [...series.bars].filter((bar) => cutoff === undefined || bar.timestamp < cutoff).sort((a, b) => a.timestamp - b.timestamp);
  const result = new Map<number, number>();
  for (let i = 1; i < bars.length; i += 1) {
    const previous = bars[i - 1]!.close; const current = bars[i]!.close;
    if (previous > 0 && current > 0 && Number.isFinite(previous) && Number.isFinite(current)) result.set(bars[i]!.timestamp, Math.log(current / previous));
  }
  return result;
}

function beta(y: number[], x: number[]): number {
  const xm = x.reduce((s, v) => s + v, 0) / Math.max(1, x.length);
  const ym = y.reduce((s, v) => s + v, 0) / Math.max(1, y.length);
  let n = 0; let d = 0;
  for (let i = 0; i < x.length; i += 1) { n += (x[i]! - xm) * (y[i]! - ym); d += (x[i]! - xm) ** 2; }
  return d <= 1e-14 ? 0 : n / d;
}

function qValues(values: number[]): number[] {
  const order = values.map((p, index) => ({ p, index })).sort((a, b) => a.p - b.p);
  const q = Array.from({ length: values.length }, () => 1); let previous = 1;
  for (let i = order.length - 1; i >= 0; i -= 1) { const rank = i + 1; previous = Math.min(previous, order[i]!.p * order.length / rank); q[order[i]!.index] = previous; }
  return q;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function candidateScore(candidate: {
  train: LegacyEvaluation;
  validation: LegacyEvaluation;
  qValue: number;
  permutationEvaluated: boolean;
  permutationP: number;
}, config: ResearchConfig): number {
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

export function runLegacyResearch(input: { series: ResearchSeries[]; config: ResearchConfig; dataCutoff?: number }): LegacyResearchComparable[] {
  const maps = new Map(input.series.map((series) => [series.symbol, returnsFor(series, input.dataCutoff)]));
  const symbols = [...maps.keys()].sort();
  const timestamps = [...new Set([...maps.values()].flatMap((map) => [...map.keys()]))].sort((a, b) => a - b);
  const raw: Array<{ leader: string; follower: string; x: number[]; y: number[]; lag: number }> = [];
  for (let leftIndex = 0; leftIndex < symbols.length; leftIndex += 1) for (let rightIndex = leftIndex + 1; rightIndex < symbols.length; rightIndex += 1) {
    const left = symbols[leftIndex]!;
    const right = symbols[rightIndex]!;
    const leftMap = maps.get(left)!; const rightMap = maps.get(right)!;
    const x: number[] = []; const y: number[] = [];
    for (const timestamp of timestamps) { const xv = leftMap.get(timestamp); const yv = rightMap.get(timestamp); if (xv !== undefined && yv !== undefined) { x.push(xv); y.push(yv); } }
    if (x.length < input.config.minOverlapBars + input.config.maxLagBars) continue;
    const start = Math.max(0, x.length - input.config.lookbackBars);
    const leftValues = x.slice(start);
    const rightValues = y.slice(start);
    for (let lag = 1; lag <= input.config.maxLagBars; lag += 1) {
      raw.push({ leader: left, follower: right, x: leftValues, y: rightValues, lag });
      raw.push({ leader: right, follower: left, x: rightValues, y: leftValues, lag });
    }
  }
  const evaluated = raw.map((candidate) => {
    const split = Math.max(input.config.minOverlapBars, Math.floor(candidate.x.length * input.config.trainRatio));
    const train = evaluate(candidate.x.slice(0, split), candidate.y.slice(0, split), candidate.lag);
    const hasValidation = candidate.y.length - split > candidate.lag + MIN_VALIDATION_BARS;
    const validation = hasValidation
      ? evaluate(candidate.x.slice(split), candidate.y.slice(split), candidate.lag)
      : { ...train, edge: 0, accuracy: 0, shape: 0, lagged: 0, synchronous: 0, pValue: 1 };
    return { ...candidate, split, train, validation, hasValidation };
  });
  const q = qValues(evaluated.map((candidate) => candidate.train.pValue));
  const assessed = evaluated.map((candidate, index) => {
    const qValue = q[index] ?? 1;
    const fdrPassed = candidate.train.edge >= input.config.minLagEdge
      && qValue <= input.config.fdrQ;
    return {
      ...candidate,
      qValue,
      permutationEvaluated: fdrPassed,
      permutationP: fdrPassed ? candidate.train.pValue : 1,
    };
  });
  const bestByCombination = new Map<string, typeof assessed[number]>();
  for (const candidate of assessed) {
    const key = [candidate.leader, candidate.follower].sort().join('\u0000');
    const current = bestByCombination.get(key);
    if (!current
      || candidateScore(candidate, input.config) > candidateScore(current, input.config)
      || (candidateScore(candidate, input.config) === candidateScore(current, input.config) && candidate.qValue < current.qValue)
      || (candidateScore(candidate, input.config) === candidateScore(current, input.config) && candidate.qValue === current.qValue && candidate.lag < current.lag)) {
      bestByCombination.set(key, candidate);
    }
  }
  return [...bestByCombination.values()]
    .map((candidate) => ({ pairId: `${candidate.leader}->${candidate.follower}:${candidate.lag}`, leader: candidate.leader, follower: candidate.follower, lag: candidate.lag, sign: candidate.train.sign, lagged: candidate.train.lagged, synchronous: candidate.train.synchronous, edge: candidate.train.edge, accuracy: candidate.train.accuracy, shape: candidate.train.shape, pValue: candidate.permutationP, qValue: candidate.qValue }))
    .sort((left, right) => left.pairId.localeCompare(right.pairId))
    .slice(0, input.config.maxPairs);
}
