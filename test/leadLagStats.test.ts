import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runResearch } from '../backend/src/research/engine.js';
import { BAR, makeBars, lagPair } from './helpers.js';

const config = { lookbackBars: 300, maxLagBars: 4, minOverlapBars: 80, trainRatio: .6, fdrQ: .1, permutations: 0, maxPairs: 20, minLagEdge: .03 };

test('纯同步相关仍可评分，但不得标成严格验证通过', () => {
  const leader = Array.from({ length: 360 }, (_, i) => Math.sin(i * .41) * .01 + Math.sin(i * .13) * .003);
  const follower = leader.map((value) => value * .9);
  const result = runResearch({ series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }], config });
  assert.equal(result.pairs.length, 1);
  assert.equal(result.pairs[0]?.statisticallyValidated, false);
});

test('独立随机多序列可以完整评分，但不制造大量严格验证候选', () => {
  const random = (seed: number) => {
    let state = seed >>> 0;
    return () => { state = (1664525 * state + 1013904223) >>> 0; return state / 0x1_0000_0000 - .5; };
  };
  const series = Array.from({ length: 8 }, (_, symbolIndex) => ({
    symbol: symbolIndex === 0 ? 'BTC' : `S${symbolIndex}`,
    bars: makeBars(symbolIndex === 0 ? 'BTC' : `S${symbolIndex}`, Array.from({ length: 360 }, random(1234 + symbolIndex * 997))),
  }));
  const result = runResearch({ series, config: { ...config, fdrQ: .1, minLagEdge: .03 } });
  assert.ok(result.pairs.filter((pair) => pair.statisticallyValidated).length <= 2);
  assert.equal(result.summary.rankedCandidateCount, 28);
});

test('所有配对统一使用 raw return，非 BTC 配对不依赖 BTC 因子', () => {
  const btc = Array.from({ length: 360 }, (_, i) => Math.sin(i * .29) * .006 + Math.cos(i * .07) * .003);
  const eth = lagPair(btc, 2, .00001, .8);
  const sol = btc.map((value, i) => value * .7 + (eth[i - 2] ?? 0) * .5 + Math.sin(i * .83) * .0002);
  const result = runResearch({ series: [{ symbol: 'BTC', bars: makeBars('BTC', btc) }, { symbol: 'ETH', bars: makeBars('ETH', eth) }, { symbol: 'SOL', bars: makeBars('SOL', sol) }], config: { ...config, fdrQ: 1, minLagEdge: .01 } });
  assert.ok(result.pairs.every((pair) => pair.returnBasis === 'raw'));
  assert.ok(result.summary.hypothesisCount > 0);
});

test('没有 BTC 时也能恢复注入的 SOL -> ETH Lead-Lag', () => {
  const leader = Array.from({ length: 420 }, (_, i) => Math.sin(i * .37) * .008 + Math.sin(i * .11) * .002);
  const follower = lagPair(leader, 2, .00001, .85);
  const result = runResearch({
    series: [{ symbol: 'SOL', bars: makeBars('SOL', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }],
    config: { ...config, lookbackBars: 360, minOverlapBars: 100, fdrQ: 1, permutations: 0, maxPairs: 20, minLagEdge: .01 },
  });
  const hit = result.pairs.find((pair) => pair.leader === 'SOL' && pair.follower === 'ETH');
  assert.ok(hit, '不应要求 BTC 才能研究 SOL -> ETH');
  assert.equal(hit!.returnBasis, 'raw');
  assert.equal(result.summary.symbolCount, 2);
  assert.equal(result.summary.pairCombinationCount, 1);
  assert.equal(result.summary.pairAxisBuiltCount, 1);
});

test('BTC 缺失或收益变化不改变其他两腿的 pair-local 轴和 raw 指标', () => {
  const leader = Array.from({ length: 420 }, (_, i) => Math.sin(i * .37) * .008 + Math.sin(i * .11) * .002);
  const follower = lagPair(leader, 2, .00001, .85);
  const baseConfig = { ...config, lookbackBars: 360, minOverlapBars: 100, fdrQ: 1, permutations: 0, maxPairs: 20, minLagEdge: .01 };
  const base = runResearch({ series: [{ symbol: 'SOL', bars: makeBars('SOL', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }], config: baseConfig });
  const btcReturns = Array.from({ length: 420 }, (_, i) => Math.cos(i * .23) * .03);
  const btcBars = makeBars('BTC', btcReturns)
    .filter((_bar, index) => index % 5 !== 0)
    .concat(makeBars('BTC', [.1, -.1], 420 * BAR));
  const withBtc = runResearch({
    series: [
      { symbol: 'SOL', bars: makeBars('SOL', leader) },
      { symbol: 'ETH', bars: makeBars('ETH', follower) },
      { symbol: 'BTC', bars: btcBars },
    ],
    config: baseConfig,
  });
  const find = (result: ReturnType<typeof runResearch>) => result.pairs.find((pair) => pair.leader === 'SOL' && pair.follower === 'ETH');
  const withoutGlobalHypothesisCounts = (pair: NonNullable<ReturnType<typeof find>>) => {
    const { hypothesisCount: _hypothesisCount, foldStats, ...rest } = pair;
    return { ...rest, foldStats: foldStats?.map(({ hypothesisCount: _foldHypothesisCount, ...fold }) => fold) };
  };
  const basePair = withoutGlobalHypothesisCounts(find(base)!);
  const btcPair = withoutGlobalHypothesisCounts(find(withBtc)!);
  assert.deepEqual(btcPair, basePair);
  assert.equal(withBtc.summary.pairCombinationCount, 3);
  assert.equal(withBtc.summary.pairAxisBuiltCount, 3);
  assert.equal(withBtc.summary.pairAxisRejectedByOverlap, 0);
});

test('共同样本不足时报告 pair-local insufficient_pair_overlap', () => {
  const result = runResearch({
    series: [
      { symbol: 'SOL', bars: makeBars('SOL', Array.from({ length: 180 }, () => .001)) },
      { symbol: 'ETH', bars: makeBars('ETH', Array.from({ length: 20 }, () => .001)) },
    ],
    config: { ...config, lookbackBars: 180, maxLagBars: 4, minOverlapBars: 80, fdrQ: 1, permutations: 0, maxPairs: 20 },
  });
  assert.equal(result.summary.pairCombinationCount, 1);
  assert.equal(result.summary.pairAxisBuiltCount, 0);
  assert.equal(result.summary.pairAxisRejectedByOverlap, 1);
  assert.ok(result.summary.pairAxisRejectedSamples?.some((sample) => sample.reason === 'insufficient_pair_overlap'));
});
