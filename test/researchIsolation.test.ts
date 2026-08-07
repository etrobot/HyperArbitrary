import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runResearch } from '../backend/src/research/engine.js';
import { buildBacktestContext } from '../backend/src/backtest/context.js';
import { BAR, makeBars, lagPair } from './helpers.js';

test('dataCutoff 后追加的数据不影响研究结果', () => {
  const leader = Array.from({ length: 260 }, (_, i) => Math.sin(i * .61) * .01);
  const follower = lagPair(leader, 2);
  const cutoff = 180 * BAR;
  const base = runResearch({
    series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }],
    dataCutoff: cutoff,
    config: { lookbackBars: 150, maxLagBars: 4, minOverlapBars: 60, trainRatio: .6, fdrQ: 1, permutations: 0, maxPairs: 10, minLagEdge: .01 },
  });
  const extended = runResearch({
    series: [{ symbol: 'BTC', bars: makeBars('BTC', leader).concat(makeBars('BTC', [1, -1], cutoff + BAR)) }, { symbol: 'ETH', bars: makeBars('ETH', follower).concat(makeBars('ETH', [1, -1], cutoff + BAR)) }],
    dataCutoff: cutoff,
    config: base.config,
  });
  assert.deepEqual(extended.pairs, base.pairs);
  assert.equal(extended.summary.hypothesisCount, base.summary.hypothesisCount);
});

test('BacktestContext dataCutoff 后不保留价格和 funding', () => {
  const bars = makeBars('A', Array.from({ length: 5 }, () => .001));
  const context = buildBacktestContext({ series: [{ symbol: 'A', bars, funding: [] }], dataCutoff: bars[3]!.timestamp });
  assert.deepEqual(context.timestamps, bars.slice(0, 3).map((bar) => bar.timestamp));
});
