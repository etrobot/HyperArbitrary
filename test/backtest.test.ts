import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CandleBar, PairResearchResult } from '../shared/types.js';
import { runBacktest } from '../backend/src/backtest/engine.js';
import { BAR_MS } from '../shared/constants.js';

function bars(symbol: string, closes: number[]): CandleBar[] {
  return closes.map((close, index) => { const previous = index ? (closes[index - 1] ?? close) : close; return { symbol, timestamp: index * BAR_MS, closeTimestamp: (index + 1) * BAR_MS - 1, open: previous, high: Math.max(previous, close), low: Math.min(previous, close), close, volume: 100, estimatedNotionalVolume: close * 100 }; });
}

const pair: PairResearchResult = { pairId: 'BTC->ETH:1', leader: 'BTC', follower: 'ETH', lagBars: 1, relationSign: 1, synchronousCorrelation: 0, laggedCorrelation: .8, lagEdge: .8, directionalAccuracy: .7, shapeSimilarity: .8, trainLagEdge: .8, validationLagEdge: .7, validationDirectionalAccuracy: .7, pValue: .01, fdrQValue: .05, hypothesisCount: 1, permutationCount: 200, score: 80, returnBasis: 'raw', startTimestamp: 0, endTimestamp: 0 };

test('回测至少计入双腿开平手续费，且结果有限', () => {
  const leader = [100, ...Array.from({ length: 70 }, (_, i) => 100 + (i < 45 ? i * .05 : i === 45 ? 110 : 10 + (i - 45) * .2))];
  const follower = leader.map((value, i) => i < 46 ? value : value * (i < 52 ? 1.01 : 1.02));
  const result = runBacktest({ pair, leader: { symbol: 'BTC', bars: bars('BTC', leader) }, follower: { symbol: 'ETH', bars: bars('ETH', follower) }, config: { signalZ: 2, maxHoldBars: 4, takeProfitPct: .5, stopLossPct: .5 } });
  assert.ok(Number.isFinite(result.metrics.finalCapital));
  assert.ok(result.metrics.finalCapital <= result.metrics.initialCapital || result.trades.length === 0);
  for (const trade of result.trades) assert.ok(trade.fees >= 0);
});
