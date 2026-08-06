import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runResearch } from '../backend/src/research/engine.js';
import { makeBars, lagPair } from './helpers.js';

const config = { lookbackBars: 300, maxLagBars: 4, minOverlapBars: 80, trainRatio: .6, fdrQ: .1, permutations: 0, maxPairs: 20, minLagEdge: .03 };

test('纯同步相关没有 lag edge 时被拒绝', () => {
  const leader = Array.from({ length: 360 }, (_, i) => Math.sin(i * .41) * .01 + Math.sin(i * .13) * .003);
  const follower = leader.map((value) => value * .9);
  const result = runResearch({ series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }], config });
  assert.equal(result.pairs.length, 0);
});

test('独立随机多序列在 FDR/edge 门槛下不制造大量候选', () => {
  const random = (seed: number) => {
    let state = seed >>> 0;
    return () => { state = (1664525 * state + 1013904223) >>> 0; return state / 0x1_0000_0000 - .5; };
  };
  const series = Array.from({ length: 8 }, (_, symbolIndex) => ({
    symbol: symbolIndex === 0 ? 'BTC' : `S${symbolIndex}`,
    bars: makeBars(symbolIndex === 0 ? 'BTC' : `S${symbolIndex}`, Array.from({ length: 360 }, random(1234 + symbolIndex * 997))),
  }));
  const result = runResearch({ series, config: { ...config, fdrQ: .1, minLagEdge: .03 } });
  assert.ok(result.pairs.length <= 2, `随机序列候选过多: ${result.pairs.length}`);
});

test('BTC 参与时 raw 与 residual 口径明确分开', () => {
  const btc = Array.from({ length: 360 }, (_, i) => Math.sin(i * .29) * .006 + Math.cos(i * .07) * .003);
  const eth = lagPair(btc, 2, .00001, .8);
  const sol = btc.map((value, i) => value * .7 + (eth[i - 2] ?? 0) * .5 + Math.sin(i * .83) * .0002);
  const result = runResearch({ series: [{ symbol: 'BTC', bars: makeBars('BTC', btc) }, { symbol: 'ETH', bars: makeBars('ETH', eth) }, { symbol: 'SOL', bars: makeBars('SOL', sol) }], config: { ...config, fdrQ: 1, minLagEdge: .01 } });
  const btcPair = result.pairs.find((pair) => pair.leader === 'BTC' || pair.follower === 'BTC');
  const nonBtcPair = result.pairs.find((pair) => pair.leader !== 'BTC' && pair.follower !== 'BTC');
  if (btcPair) assert.equal(btcPair.returnBasis, 'raw');
  if (nonBtcPair) assert.equal(nonBtcPair.returnBasis, 'residual');
  assert.ok(result.summary.hypothesisCount > 0);
});
