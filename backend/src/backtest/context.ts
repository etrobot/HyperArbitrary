import type { CandleBar, FundingBar, PairResearchResult, TrendProfile } from '../../../shared/types.js';
import { buildMarketFrame, type MarketFrame } from '../frames/marketFrame.js';
import type { BacktestSeries } from './portfolioEngine.js';
import { computeTrendAdjustment, buildTrendProfile } from '../features/trend.js';
import { pairBeta } from './signals/leadLag.js';
import { structuredLog } from '../util/structuredLog.js';
import { HOUR_MS } from '../../../shared/constants.js';

export const BACKTEST_FEATURE_ENGINE_VERSION = 'backtest-context-v1';

export interface BacktestContext {
  readonly symbols: string[];
  readonly timestamps: number[];
  readonly timestampIndex: ReadonlyMap<number, number>;
  readonly seriesBySymbol: ReadonlyMap<string, BacktestSeries>;
  readonly barsBySymbol: ReadonlyMap<string, ReadonlyMap<number, CandleBar>>;
  readonly fundingBySymbol: ReadonlyMap<string, ReadonlyMap<number, number>>;
  readonly closeBySymbol: ReadonlyMap<string, Float64Array>;
  readonly closeValidBySymbol: ReadonlyMap<string, Uint8Array>;
  readonly openBySymbol: ReadonlyMap<string, Float64Array>;
  readonly openValidBySymbol: ReadonlyMap<string, Uint8Array>;
  readonly datasetVersion: string | null;
  readonly dataCutoff: number | null;
  readonly featureEngineVersion: string;
  readonly marketFrame: MarketFrame;
  /** Lazily populated, read-only-by-contract pair feature cache shared by trials. */
  readonly pairFeatures: Map<string, BacktestPairFeatures>;
  readonly trendProfilesBySymbol: Map<string, Array<TrendProfile | undefined>>;
}

export interface BacktestPairFeatures {
  readonly pairId: string;
  readonly leader: string;
  readonly follower: string;
  /** Indices into the global Context timeline where both bars exist. */
  readonly globalIndices: Int32Array;
  /** local return index -> global Context index; -1 when unavailable. */
  readonly localIndexByGlobal: Int32Array;
  readonly leaderReturns: Float64Array;
  readonly followerReturns: Float64Array;
  readonly signalVolatility: Float64Array;
  readonly beta: number;
  readonly sigmaSpread: number;
  readonly trendAdjustmentByGlobal: Float64Array;
}

export function buildBacktestContext(input: {
  series: BacktestSeries[];
  datasetVersion?: string | null;
  dataCutoff?: number | null;
}): BacktestContext {
  const cutoff = input.dataCutoff ?? Number.POSITIVE_INFINITY;
  const normalizedInputSeries = input.series.map((series) => ({
    ...series,
    bars: series.bars.filter((bar) => bar.timestamp < cutoff && bar.closeTimestamp <= cutoff),
    funding: (series.funding ?? []).filter((row) => row.timestamp < cutoff),
  }));
  const seriesBySymbol = new Map<string, BacktestSeries>();
  const barsBySymbol = new Map<string, Map<number, CandleBar>>();
  const fundingBySymbol = new Map<string, Map<number, number>>();
  const timestampSet = new Set<number>();
  for (const series of normalizedInputSeries) {
    if (seriesBySymbol.has(series.symbol)) throw new Error(`回测 series 存在重复 symbol: ${series.symbol}`);
    const bars = [...series.bars].sort((a, b) => a.timestamp - b.timestamp);
    const barMap = new Map<number, CandleBar>();
    for (const bar of bars) {
      if (barMap.has(bar.timestamp)) throw new Error(`回测 candles 存在重复时间点: ${series.symbol}@${bar.timestamp}`);
      barMap.set(bar.timestamp, bar);
      timestampSet.add(bar.timestamp);
    }
    const fundingMap = new Map<number, number>();
    for (const row of series.funding ?? []) {
      if (fundingMap.has(row.timestamp)) throw new Error(`回测 funding 存在重复时间点: ${series.symbol}@${row.timestamp}`);
      fundingMap.set(row.timestamp, row.fundingRate);
    }
    const normalized = { ...series, bars, funding: series.funding ? [...series.funding].sort((a, b) => a.timestamp - b.timestamp) : [] };
    seriesBySymbol.set(series.symbol, normalized);
    barsBySymbol.set(series.symbol, barMap);
    fundingBySymbol.set(series.symbol, fundingMap);
  }
  const timestamps = [...timestampSet].sort((a, b) => a - b);
  const timestampIndex = new Map(timestamps.map((timestamp, index) => [timestamp, index]));
  const marketFrame = buildMarketFrame({
    candles: normalizedInputSeries.flatMap((series) => series.bars),
    funding: normalizedInputSeries.flatMap((series) => series.funding ?? []),
    datasetVersion: input.datasetVersion,
    dataCutoff: input.dataCutoff,
    includeRolling: false,
  });
  const closeBySymbol = new Map<string, Float64Array>();
  const closeValidBySymbol = new Map<string, Uint8Array>();
  const openBySymbol = new Map<string, Float64Array>();
  const openValidBySymbol = new Map<string, Uint8Array>();
  for (const symbol of seriesBySymbol.keys()) {
    const close = new Float64Array(timestamps.length);
    const valid = new Uint8Array(timestamps.length);
    const open = new Float64Array(timestamps.length);
    const openValid = new Uint8Array(timestamps.length);
    const bars = barsBySymbol.get(symbol)!;
    for (let i = 0; i < timestamps.length; i += 1) {
      const bar = bars.get(timestamps[i]!);
      if (bar && Number.isFinite(bar.close) && bar.close > 0) {
        close[i] = bar.close;
        valid[i] = 1;
      }
      if (bar && Number.isFinite(bar.open) && bar.open > 0) { open[i] = bar.open; openValid[i] = 1; }
    }
    closeBySymbol.set(symbol, close);
    closeValidBySymbol.set(symbol, valid);
    openBySymbol.set(symbol, open);
    openValidBySymbol.set(symbol, openValid);
  }
  const result = {
    symbols: [...seriesBySymbol.keys()].sort(),
    timestamps,
    timestampIndex,
    seriesBySymbol,
    barsBySymbol,
    fundingBySymbol,
    closeBySymbol,
    closeValidBySymbol,
    openBySymbol,
    openValidBySymbol,
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? null,
    featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION,
    marketFrame,
    pairFeatures: new Map(),
    trendProfilesBySymbol: new Map(),
  };
  structuredLog({ level: 'info', module: 'backtestContext', stage: 'context_build', operation: 'backtestContext', symbolCount: result.symbols.length, barCount: result.marketFrame.metadata.candleRows, datasetVersion: result.datasetVersion, dataCutoff: result.dataCutoff, featureEngineVersion: result.featureEngineVersion, durationMs: result.marketFrame.metadata.durationMs });
  return result;
}

function upperBound(values: readonly { timestamp: number }[], timestamp: number): number {
  let lo = 0; let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid]!.timestamp <= timestamp) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Build one timestamp's trend profile from the Context-owned sorted arrays.
 * The profile cache means a repeated optimizer trial never rebuilds the same
 * historical snapshot or scans all bars to find its cutoff.
 */
export function trendProfileFromContext(context: BacktestContext, symbol: string, globalIndex: number): TrendProfile | null {
  const timestamp = context.timestamps[globalIndex];
  if (timestamp === undefined) return null;
  const series = context.seriesBySymbol.get(symbol);
  if (!series) return null;
  let profiles = context.trendProfilesBySymbol.get(symbol);
  if (!profiles) {
    profiles = new Array<TrendProfile | undefined>(context.timestamps.length);
    context.trendProfilesBySymbol.set(symbol, profiles);
    // Build the complete timestamp array once per symbol. Each snapshot is
    // bounded by its own timestamp, so later bars cannot affect earlier
    // profiles; repeated optimizer trials then perform only O(1) reads.
    const fundingRows = series.funding ?? [];
    for (let index = 0; index < context.timestamps.length; index += 1) {
      const snapshotTimestamp = context.timestamps[index]!;
      const end = upperBound(series.bars, snapshotTimestamp);
      if (end < 24) continue;
      const bars = series.bars.slice(Math.max(0, end - 720), end);
      const fundingEnd = upperBound(fundingRows, snapshotTimestamp);
      const funding = fundingRows.slice(Math.max(0, fundingEnd - 720), fundingEnd);
      profiles[index] = buildTrendProfile({ symbol, timestamp: snapshotTimestamp, bars, funding });
    }
  }
  return profiles[globalIndex] ?? null;
}

function sideForRelation(sign: 1 | -1): 'long_follower' | 'short_follower' {
  return sign > 0 ? 'long_follower' : 'short_follower';
}

export function getBacktestPairFeatures(context: BacktestContext, pair: PairResearchResult, endTimestamp?: number): BacktestPairFeatures | null {
  const key = `${pair.pairId}\u0000${pair.leader}\u0000${pair.follower}`;
  const featureEnd = endTimestamp ?? Number.POSITIVE_INFINITY;
  const cached = context.pairFeatures.get(`${key}\u0000${pair.relationSign}\u0000${featureEnd}`);
  if (cached) {
    structuredLog({ level: 'debug', module: 'backtestContext', stage: 'pair_feature_cache_hit', operation: 'backtestContext', pairCount: 1, datasetVersion: context.datasetVersion, dataCutoff: context.dataCutoff, featureEngineVersion: context.featureEngineVersion, cacheHit: true });
    return cached;
  }
  const leaderBars = context.barsBySymbol.get(pair.leader);
  const followerBars = context.barsBySymbol.get(pair.follower);
  if (!leaderBars || !followerBars) return null;
  const global: number[] = [];
  for (let i = 0; i < context.timestamps.length; i += 1) {
    const timestamp = context.timestamps[i]!;
    if (timestamp >= featureEnd) break;
    const leader = leaderBars.get(timestamp);
    const follower = followerBars.get(timestamp);
    if (leader && follower
      && Number.isFinite(leader.close) && leader.close > 0
      && Number.isFinite(follower.close) && follower.close > 0) global.push(i);
  }
  if (global.length < 2) return null;
  const returnGlobal: number[] = [];
  const leaderReturnValues: number[] = [];
  const followerReturnValues: number[] = [];
  for (let i = 1; i < global.length; i += 1) {
    const previous = global[i - 1]!;
    const current = global[i]!;
    const previousTimestamp = context.timestamps[previous]!;
    const timestamp = context.timestamps[current]!;
    // A missing hourly bar is a hard boundary. Never turn a multi-hour price
    // change into a one-bar return, and let the signal volatility restart
    // after the gap.
    if (timestamp - previousTimestamp !== HOUR_MS) {
      continue;
    }
    const previousLeader = leaderBars.get(previousTimestamp)!.close;
    const currentLeader = leaderBars.get(timestamp)!.close;
    const previousFollower = followerBars.get(previousTimestamp)!.close;
    const currentFollower = followerBars.get(timestamp)!.close;
    if (!(previousLeader > 0 && currentLeader > 0 && previousFollower > 0 && currentFollower > 0)) {
      continue;
    }
    returnGlobal.push(current);
    leaderReturnValues.push(Math.log(currentLeader / previousLeader));
    followerReturnValues.push(Math.log(currentFollower / previousFollower));
  }
  if (returnGlobal.length < 30) return null;
  const leaderReturns = Float64Array.from(leaderReturnValues);
  const followerReturns = Float64Array.from(followerReturnValues);
  const signalVolatility = new Float64Array(leaderReturns.length);
  let segmentStart = 0;
  for (let i = 0; i < leaderReturns.length; i += 1) {
    // `returnGlobal` is built in hourly segments. A discontinuity is encoded
    // by a non-consecutive global index; restart the volatility window there.
    if (i > 0) {
      const previousTimestamp = context.timestamps[returnGlobal[i - 1]!]!;
      const timestamp = context.timestamps[returnGlobal[i]!]!;
      if (timestamp - previousTimestamp !== HOUR_MS) segmentStart = i;
    }
    const start = Math.max(segmentStart, i - 48);
    const count = i - start;
    if (count < 12) continue;
    let sum = 0; let sumSquares = 0;
    for (let j = start; j < i; j += 1) {
      const item = leaderReturns[j]!;
      sum += item; sumSquares += item * item;
    }
    signalVolatility[i] = Math.sqrt(Math.max(0, sumSquares / count - (sum / count) ** 2));
  }
  const beta = pairBeta(followerReturns, leaderReturns);
  let sigmaSum = 0;
  for (let i = 0; i < leaderReturns.length; i += 1) {
    const spread = followerReturns[i]! - beta * leaderReturns[i]!;
    sigmaSum += spread * spread;
  }
  const sigmaSpread = leaderReturns.length ? Math.sqrt(sigmaSum / leaderReturns.length) : 0;
  const localIndexByGlobal = new Int32Array(context.timestamps.length);
  localIndexByGlobal.fill(-1);
  for (let i = 0; i < returnGlobal.length; i += 1) localIndexByGlobal[returnGlobal[i]!] = i;
  const features: BacktestPairFeatures = {
    pairId: pair.pairId,
    leader: pair.leader,
    follower: pair.follower,
    globalIndices: Int32Array.from(returnGlobal),
    localIndexByGlobal,
    leaderReturns,
    followerReturns,
    signalVolatility,
    beta,
    sigmaSpread,
    trendAdjustmentByGlobal: new Float64Array(context.timestamps.length).fill(Number.NaN),
  };
  context.pairFeatures.set(`${key}\u0000${pair.relationSign}\u0000${featureEnd}`, features);
  structuredLog({ level: 'debug', module: 'backtestContext', stage: 'pair_feature_build', operation: 'backtestContext', pairCount: 1, barCount: global.length, datasetVersion: context.datasetVersion, dataCutoff: context.dataCutoff, featureEngineVersion: context.featureEngineVersion, cacheHit: false });
  return features;
}

export function pairTrendAdjustmentFor(context: BacktestContext, features: BacktestPairFeatures, relationSign: 1 | -1, globalIndex: number): number {
  const cached = features.trendAdjustmentByGlobal[globalIndex];
  if (cached !== undefined && Number.isFinite(cached)) return cached;
  const follower = trendProfileFromContext(context, features.follower, globalIndex);
  const leader = trendProfileFromContext(context, features.leader, globalIndex);
  if (!follower || !leader) { features.trendAdjustmentByGlobal[globalIndex] = 0; return 0; }
  const adjustment = computeTrendAdjustment({ follower, leader, side: sideForRelation(relationSign) }).adjustment;
  features.trendAdjustmentByGlobal[globalIndex] = adjustment;
  return adjustment;
}

/** Exact next-bar execution price. Missing opens are not silently replaced by a stale close. */
export function executionPriceFromContext(context: BacktestContext, symbol: string, timestamp: number): number | null {
  const index = context.timestampIndex.get(timestamp);
  const open = context.openBySymbol.get(symbol);
  const valid = context.openValidBySymbol.get(symbol);
  if (index === undefined || !open || !valid || valid[index] !== 1) return null;
  return open[index]!;
}

export function markPriceFromContext(context: BacktestContext, symbol: string, timestamp: number): number | null {
  const exactIndex = context.timestampIndex.get(timestamp);
  const close = context.closeBySymbol.get(symbol);
  const valid = context.closeValidBySymbol.get(symbol);
  if (exactIndex === undefined || !close || !valid || valid[exactIndex] !== 1) return null;
  return close[exactIndex]!;
}
