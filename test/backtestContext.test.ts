import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBacktestContext, executionPriceFromContext, getBacktestPairFeatures, markPriceFromContext, trendProfileFromContext } from '../backend/src/backtest/context.js';
import { BAR, makeBars, makeFunding } from './helpers.js';

test('BacktestContext 预计算确定性时间轴和精确价格，缺口不填值', () => {
  const context = buildBacktestContext({
    series: [
      { symbol: 'A', bars: makeBars('A', [0, 0.01, 0], 0), funding: makeFunding('A', 3) },
      { symbol: 'B', bars: makeBars('B', [0, 0, 0], 0) },
    ],
  });
  assert.deepEqual(context.timestamps, [0, BAR, BAR * 2]);
  assert.equal(markPriceFromContext(context, 'A', BAR), context.closeBySymbol.get('A')![1]);
  assert.equal(markPriceFromContext(context, 'A', BAR * 2 + 1), null, '非精确 timestamp 不得回退到旧 close');
  assert.equal(markPriceFromContext(context, 'missing', BAR), null);
  assert.equal(executionPriceFromContext(context, 'A', BAR), context.seriesBySymbol.get('A')!.bars[1]!.open, '成交必须读取下一根 bar open');
  assert.equal(executionPriceFromContext(context, 'A', BAR + 1), null, '没有精确 bar 时不伪造成交价');
});

test('BacktestContext 拒绝重复 candle/funding 时间点', () => {
  const bars = makeBars('A', [0, 0]);
  assert.throws(() => buildBacktestContext({ series: [{ symbol: 'A', bars: [bars[0]!, bars[0]!], funding: [] }] }), /candles 存在重复/);
  assert.throws(() => buildBacktestContext({ series: [{ symbol: 'A', bars, funding: [{ symbol: 'A', timestamp: 0, fundingRate: 0 }, { symbol: 'A', timestamp: 0, fundingRate: 0 }] }] }), /funding 存在重复/);
  assert.throws(() => buildBacktestContext({ series: [{ symbol: 'A', bars: [] }, { symbol: 'A', bars: [] }] }), /重复 symbol/);
});

test('BacktestContext 不把无效 close 转成零收益特征', () => {
  const barsA = makeBars('A', Array.from({ length: 40 }, () => 0));
  const barsB = makeBars('B', Array.from({ length: 40 }, () => 0));
  barsB[16] = { ...barsB[16]!, close: 0 };
  const context = buildBacktestContext({ series: [{ symbol: 'A', bars: barsA }, { symbol: 'B', bars: barsB }] });
  const pair = {
    pairId: 'A->B:1', leader: 'A', follower: 'B', lagBars: 1, relationSign: 1 as const,
    synchronousCorrelation: 0, laggedCorrelation: 0, lagEdge: 0, directionalAccuracy: .5,
    shapeSimilarity: 0, trainLagEdge: 0, validationLagEdge: 0, validationDirectionalAccuracy: .5,
    pValue: 1, fdrQValue: 1, hypothesisCount: 1, permutationCount: 0, score: 0,
    returnBasis: 'raw' as const, startTimestamp: 0, endTimestamp: BAR * 31,
  };
  const features = getBacktestPairFeatures(context, pair);
  assert.ok(features);
  assert.ok(!features.globalIndices.includes(16));
});

test('BacktestContext 缺 15m bar 不跨缺口构造长收益，且信号波动窗口重新开始', () => {
  const values = Array.from({ length: 80 }, () => 0.001);
  const barsA = makeBars('A', values);
  const barsB = makeBars('B', values);
  barsA.splice(20, 1);
  barsB.splice(20, 1);
  const context = buildBacktestContext({ series: [{ symbol: 'A', bars: barsA }, { symbol: 'B', bars: barsB }] });
  const pair = {
    pairId: 'A->B:1', leader: 'A', follower: 'B', lagBars: 1, relationSign: 1 as const,
    synchronousCorrelation: 0, laggedCorrelation: 0, lagEdge: 0, directionalAccuracy: .5,
    shapeSimilarity: 0, trainLagEdge: 0, validationLagEdge: 0, validationDirectionalAccuracy: .5,
    pValue: 1, fdrQValue: 1, hypothesisCount: 1, permutationCount: 0, score: 0,
    returnBasis: 'raw' as const, startTimestamp: 0, endTimestamp: BAR * 80,
  };
  const features = getBacktestPairFeatures(context, pair)!;
  const afterGap = context.timestampIndex.get(BAR * 21);
  assert.ok(afterGap !== undefined);
  assert.equal(features.localIndexByGlobal[afterGap!], -1, '缺口后的第一根 bar 不应使用跨缺口收益');
  const next = context.timestampIndex.get(BAR * 22)!;
  const nextLocal = features.localIndexByGlobal[next]!;
  assert.ok(nextLocal >= 0);
  assert.equal(features.signalVolatility[nextLocal], 0, '缺口后波动窗口必须重新积累');
});

test('BacktestContext 趋势 profile 按 symbol 预计算且不读取未来 bar', () => {
  const values = Array.from({ length: 400 }, (_, i) => Math.sin(i * 0.2) * 0.01);
  const baseBars = makeBars('A', values);
  const changedBars = baseBars.map((bar) => bar.timestamp >= 250 * BAR ? { ...bar, close: bar.close * 20 } : bar);
  const base = buildBacktestContext({ series: [{ symbol: 'A', bars: baseBars }] });
  const changed = buildBacktestContext({ series: [{ symbol: 'A', bars: changedBars }] });
  const earlyIndex = base.timestampIndex.get(200 * BAR)!;
  const baseProfile = trendProfileFromContext(base, 'A', earlyIndex);
  const changedProfile = trendProfileFromContext(changed, 'A', earlyIndex);
  assert.deepEqual(changedProfile, baseProfile);
  assert.equal(trendProfileFromContext(base, 'A', earlyIndex), baseProfile);
});
