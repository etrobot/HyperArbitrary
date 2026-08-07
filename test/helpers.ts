import type { CandleBar, FundingBar, PairResearchResult } from '../shared/types.js';
import { BAR_MS, HOUR_MS } from '../shared/constants.js';

export const BAR = BAR_MS;
export const HOUR = HOUR_MS;

export function makeBars(symbol: string, returns: number[], startMillis = 0): CandleBar[] {
  let price = 100;
  return returns.map((change, index) => {
    const open = price;
    price *= Math.exp(change || 0);
    return {
      symbol,
      timestamp: startMillis + index * BAR,
      closeTimestamp: startMillis + (index + 1) * BAR - 1,
      open,
      high: Math.max(open, price),
      low: Math.min(open, price),
      close: price,
      volume: 1000,
      estimatedNotionalVolume: price * 1000,
    };
  });
}

export function makeFunding(symbol: string, length: number, rate = 0.0001): FundingBar[] {
  return Array.from({ length }, (_, i) => ({ symbol, timestamp: i * HOUR, fundingRate: rate }));
}

/** 生成 leader 提前 lag 根 bar 的合成 follower（含噪声），复现 lag 关系。 */
export function lagPair(leaderReturns: number[], lag: number, noise = 0.0002, scale = 0.9): number[] {
  return leaderReturns.map((_value, i) => (i < lag ? 0 : (leaderReturns[i - lag] ?? 0) * scale + Math.sin(i * 1.9) * noise));
}

export function syntheticPair(
  leader: string,
  follower: string,
  leaderReturns: number[],
  followerReturns: number[],
  lag: number,
): PairResearchResult {
  return {
    pairId: `${leader}->${follower}:${lag}`,
    leader,
    follower,
    lagBars: lag,
    relationSign: 1,
    synchronousCorrelation: 0.1,
    laggedCorrelation: 0.5,
    lagEdge: 0.2,
    directionalAccuracy: 0.6,
    shapeSimilarity: 0.4,
    trainLagEdge: 0.2,
    validationLagEdge: 0.18,
    validationDirectionalAccuracy: 0.58,
    pValue: 0.01,
    fdrQValue: 0.05,
    hypothesisCount: 100,
    permutationCount: 0,
    score: 70,
    returnBasis: 'raw',
    startTimestamp: 0,
    endTimestamp: leaderReturns.length * BAR,
  };
}
