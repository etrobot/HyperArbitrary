/**
 * Small, allocation-heavy reference implementation used only by equivalence
 * tests. It intentionally mirrors the pre-MarketFrame pair/lag semantics and
 * is never used by the production API.
 */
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

export function runLegacyResearch(input: { series: ResearchSeries[]; config: ResearchConfig; dataCutoff?: number }): LegacyResearchComparable[] {
  const maps = new Map(input.series.map((series) => [series.symbol, returnsFor(series, input.dataCutoff)]));
  const symbols = [...maps.keys()].sort();
  const timestamps = [...new Set([...maps.values()].flatMap((map) => [...map.keys()]))].sort((a, b) => a - b).slice(-input.config.lookbackBars);
  const raw: Array<{ leader: string; follower: string; x: number[]; y: number[]; lag: number }> = [];
  for (const leader of symbols) for (const follower of symbols) {
    if (leader === follower) continue;
    const leaderMap = maps.get(leader)!; const followerMap = maps.get(follower)!;
    const x: number[] = []; const y: number[] = [];
    for (const timestamp of timestamps) { const xv = leaderMap.get(timestamp); const yv = followerMap.get(timestamp); if (xv !== undefined && yv !== undefined) { x.push(xv); y.push(yv); } }
    if (x.length < input.config.minOverlapBars + input.config.maxLagBars) continue;
    for (let lag = 1; lag <= input.config.maxLagBars; lag += 1) raw.push({ leader, follower, x, y, lag });
  }
  const evaluated = raw.map((candidate) => {
    const split = Math.max(input.config.minOverlapBars, Math.floor(candidate.x.length * input.config.trainRatio));
    const train = evaluate(candidate.x.slice(0, split), candidate.y.slice(0, split), candidate.lag);
    const validation = candidate.y.length - split > candidate.lag + 10 ? evaluate(candidate.x.slice(split), candidate.y.slice(split), candidate.lag) : { ...train, edge: 0, accuracy: 0, shape: 0, lagged: 0, synchronous: 0, pValue: 1 };
    return { ...candidate, split, train, validation };
  });
  const q = qValues(evaluated.map((candidate) => candidate.train.pValue));
  return evaluated
    .map((candidate, index) => ({ ...candidate, qValue: q[index] ?? 1 }))
    .filter((candidate) => candidate.train.edge >= input.config.minLagEdge && candidate.validation.edge >= input.config.minLagEdge && candidate.validation.sign === candidate.train.sign && candidate.validation.accuracy >= 0.5 && candidate.qValue <= input.config.fdrQ)
    .sort((a, b) => b.train.edge - a.train.edge)
    .slice(0, Math.max(input.config.maxPairs * 5, input.config.maxPairs))
    .filter((candidate) => input.config.permutations === 0)
    .filter((candidate) => candidate.train.pValue <= 0.05)
    .map((candidate) => ({ pairId: `${candidate.leader}->${candidate.follower}:${candidate.lag}`, leader: candidate.leader, follower: candidate.follower, lag: candidate.lag, sign: candidate.train.sign, lagged: candidate.train.lagged, synchronous: candidate.train.synchronous, edge: candidate.train.edge, accuracy: candidate.train.accuracy, shape: candidate.train.shape, pValue: candidate.train.pValue, qValue: candidate.qValue }));
}
