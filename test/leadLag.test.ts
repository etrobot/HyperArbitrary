import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CandleBar } from '../shared/types.js';
import { runResearch } from '../backend/src/research/engine.js';
import { BAR_MS } from '../shared/constants.js';

function bars(symbol: string, returns: number[]): CandleBar[] {
  let price = 100;
  return returns.map((change, index) => {
    const previous = price; price *= Math.exp(change);
    return { symbol, timestamp: index * BAR_MS, closeTimestamp: (index + 1) * BAR_MS - 1, open: previous, high: Math.max(previous, price), low: Math.min(previous, price), close: price, volume: 1000, estimatedNotionalVolume: price * 1000 };
  });
}

test('研究能恢复合成的两根 bar Lead-Lag 关系', () => {
  const leaderReturns = Array.from({ length: 220 }, (_, i) => Math.sin(i * 0.71) * 0.01 + Math.sin(i * 0.17) * 0.003);
  const followerReturns = leaderReturns.map((_value, i) => i < 2 ? 0 : (leaderReturns[i - 2] ?? 0) * 0.9 + Math.sin(i * 1.9) * 0.0002);
  const result = runResearch({
    series: [{ symbol: 'BTC', bars: bars('BTC', leaderReturns) }, { symbol: 'ETH', bars: bars('ETH', followerReturns) }],
    config: { lookbackBars: 210, maxLagBars: 4, minOverlapBars: 100, trainRatio: 0.7, fdrQ: 1, minLagEdge: 0.05, permutations: 0, maxPairs: 10 },
  });
  assert.ok(result.pairs.some((pair) => pair.leader === 'BTC' && pair.follower === 'ETH' && pair.lagBars === 2));
});
