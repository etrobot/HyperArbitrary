import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rollingContextBars, runResearch, runRollingResearch } from '../backend/src/research/engine.js';
import { makeBars } from './helpers.js';

function lagSeries(): { leader: number[]; follower: number[] } {
  const leader = Array.from({ length: 700 }, (_, i) => Math.sin(i * 0.71) * 0.01 + Math.sin(i * 0.17) * 0.003);
  const follower = leader.map((_value, i) => i < 2 ? 0 : (leader[i - 2] ?? 0) * 0.9 + Math.sin(i * 1.9) * 0.0002);
  return { leader, follower };
}

test('三折滚动上下文只增加两次前推步长', () => {
  assert.equal(rollingContextBars({ lookbackBars: 600 }, { folds: 3, rollStepBars: 60 }), 720);
  assert.equal(rollingContextBars({ lookbackBars: 600 }, { folds: 1, rollStepBars: 60 }), 600);
});

test('滚动研究可恢复合成 lag-2 配对，并给出稳定性特征', () => {
  const { leader, follower } = lagSeries();
  const result = runRollingResearch({
    series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }],
    config: { lookbackBars: 600, maxLagBars: 4, minOverlapBars: 120, fdrQ: 1, permutations: 0, trainRatio: 0.6, minLagEdge: 0.03, maxPairs: 10 },
    options: { folds: 3, rollStepBars: 60, seed: 42, trend: false, validationRatio: 0.2 },
  });
  assert.equal(result.rolling, true);
  assert.ok(result.folds.length >= 1);
  const hit = result.pairs.find((p) => p.leader === 'BTC' && p.follower === 'ETH');
  assert.ok(hit, '应能恢复 BTC->ETH 配对');
  assert.equal(hit!.lagBars, 2);
  assert.ok(hit!.foldsSelected !== undefined && hit!.foldsSelected >= 1);
  assert.ok(hit!.selectionRate !== undefined);
  assert.ok(hit!.lagStability !== undefined);
  assert.ok(hit!.foldStats?.length);
  for (const fold of hit!.foldStats ?? []) {
    assert.ok(Number.isFinite(fold.pValue));
    assert.ok(Number.isFinite(fold.fdrQValue));
    assert.ok(Number.isFinite(fold.permutationP));
    assert.ok(fold.hypothesisCount > 0);
  }
});

test('滚动研究同一 seed 结果可复现', () => {
  const { leader, follower } = lagSeries();
  const opts = { folds: 2, rollStepBars: 80, seed: 7, trend: false, validationRatio: 0.2 };
  const config = { lookbackBars: 600, maxLagBars: 4, minOverlapBars: 120, fdrQ: 1, permutations: 0, trainRatio: 0.6, minLagEdge: 0.03, maxPairs: 10 };
  const a = runRollingResearch({ series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }], config, options: opts });
  const b = runRollingResearch({ series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }], config, options: opts });
  assert.deepEqual(a.pairs.map((p) => [p.pairId, p.score]), b.pairs.map((p) => [p.pairId, p.score]));
});

test('滚动研究为请求的多折保留滚动历史，不静默退化为单折', () => {
  const values = Array.from({ length: 5400 }, (_, i) => Math.sin(i * 0.37) * 0.01);
  const result = runRollingResearch({
    series: [
      { symbol: 'BTC', bars: makeBars('BTC', values) },
      { symbol: 'ETH', bars: makeBars('ETH', values.map((value, i) => value * 0.8 + Math.cos(i * 0.11) * 0.0002)) },
    ],
    config: { lookbackBars: 2160, maxLagBars: 4, minOverlapBars: 360, fdrQ: 0, permutations: 0, maxPairs: 10, minLagEdge: 2 },
    options: { folds: 3, rollStepBars: 180, seed: 19, trend: false, validationRatio: 0.2 },
  });
  assert.equal(result.folds.length, 3);
});

test('验证窗样本不足时仍保留评分，但不得伪装成验证结果', () => {
  const leader = Array.from({ length: 60 }, (_, i) => Math.sin(i * 0.9) * 0.01);
  const follower = leader.map((_v, i) => i < 2 ? 0 : (leader[i - 2] ?? 0) * 0.9 + Math.sin(i) * 0.0002);
  // trainRatio 极高使验证窗极小：训练信号可评分，但不能标成验证通过。
  const result = runResearch({
    series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }],
    config: { lookbackBars: 60, maxLagBars: 3, minOverlapBars: 40, trainRatio: 0.9, fdrQ: 1, minLagEdge: 0.01, permutations: 0, maxPairs: 10 },
  });
  const hit = result.pairs.find((p) => p.leader === 'BTC' && p.follower === 'ETH');
  assert.ok(hit);
  assert.equal(hit.statisticallyValidated, false);
  assert.equal(hit.validationStatus, 'observed');
  assert.equal(hit.validationPassedFolds, 0);
  assert.equal(hit.validationDirectionalAccuracy, 0);
});

test('严格检验无人通过时仍返回连续评分排行与验证状态', () => {
  const values = Array.from({ length: 700 }, (_, i) => Math.sin(i * 0.43) * 0.01);
  const result = runRollingResearch({
    series: [{ symbol: 'BTC', bars: makeBars('BTC', values) }, { symbol: 'ETH', bars: makeBars('ETH', values.map((value, i) => value * 0.7 + Math.cos(i) * 0.001)) }],
    config: { lookbackBars: 600, maxLagBars: 4, minOverlapBars: 120, fdrQ: 0, permutations: 0, maxPairs: 10, minLagEdge: 2 },
    options: { folds: 2, rollStepBars: 60, seed: 11, trend: false, validationRatio: 0.2 },
  });
  assert.equal(result.pairs.length, 1);
  assert.ok(result.pairs.every((pair) => pair.validationStatus === 'observed' && pair.statisticallyValidated === false));
  assert.ok(result.pairs.every((pair) => Number.isFinite(pair.score)));
  assert.ok(result.folds.length >= 1);
  assert.ok(result.summary.hypothesisCount > 0);
  assert.equal(result.summary.stableCandidateCount, 0);
  assert.equal(result.summary.rankedCandidateCount, 1);
  assert.ok(result.folds.every((fold) => fold.rankedCandidates === 1));
  assert.ok(result.dataCutoff > 0);
});

test('严格 fold 数为零时仍按已评分 fold 聚合真实验证命中率', () => {
  const { leader, follower } = lagSeries();
  const result = runRollingResearch({
    series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }],
    config: { lookbackBars: 600, maxLagBars: 4, minOverlapBars: 120, fdrQ: 1, permutations: 0, trainRatio: 0.6, minLagEdge: 2, maxPairs: 10 },
    options: { folds: 2, rollStepBars: 80, seed: 7, trend: false, validationRatio: 0.2 },
  });
  const pair = result.pairs.find((item) => item.leader === 'BTC' && item.follower === 'ETH');
  assert.ok(pair);
  assert.equal(pair!.foldsSelected, 0);
  assert.ok((pair!.observedFolds ?? 0) > 0);
  assert.ok(pair!.validationDirectionalAccuracy > 0.5);
});

test('20 个完整标的形成 190 个无序评分组合，方向由双向 lag 扫描推断', () => {
  const series = Array.from({ length: 20 }, (_, symbolIndex) => ({
    symbol: `S${symbolIndex}`,
    bars: makeBars(`S${symbolIndex}`, Array.from({ length: 2160 }, (_, index) => Math.sin(index * (0.17 + symbolIndex * 0.003)) * 0.01)),
  }));
  const result = runRollingResearch({
    series,
    config: { lookbackBars: 1800, maxLagBars: 3, minOverlapBars: 360, fdrQ: 0, permutations: 0, maxPairs: 10, minLagEdge: 2 },
    options: { folds: 2, rollStepBars: 180, seed: 23, trend: false, validationRatio: 0.2 },
  });
  assert.equal(result.summary.pairCombinationCount, 190);
  assert.equal(result.summary.pairAxisBuiltCount, 190);
  assert.equal(result.summary.rankedCandidateCount, 190);
  assert.equal(result.summary.hypothesisCount, 190 * 2 * 3 * 2);
  assert.equal(result.pairs.length, 10);
  assert.ok(result.pairs.every((pair) => Number.isFinite(pair.score)));
  const combinations = result.pairs.map((pair) => [pair.leader, pair.follower].sort().join('\u0000'));
  assert.equal(new Set(combinations).size, combinations.length);
});

test('Top 50 完整标的形成 1225 个无序评分候选', () => {
  const series = Array.from({ length: 50 }, (_, symbolIndex) => ({
    symbol: `TOP${String(symbolIndex).padStart(2, '0')}`,
    bars: makeBars(`TOP${String(symbolIndex).padStart(2, '0')}`, Array.from(
      { length: 160 },
      (_, index) => Math.sin(index * (0.21 + symbolIndex * 0.0017)) * 0.01 + Math.cos(index * 0.07) * 0.002,
    )),
  }));
  const result = runResearch({
    series,
    config: { lookbackBars: 120, maxLagBars: 1, minOverlapBars: 60, fdrQ: 0, permutations: 0, trainRatio: 0.5, maxPairs: 50, minLagEdge: 2 },
  });
  assert.equal(result.summary.symbolCount, 50);
  assert.equal(result.summary.pairCombinationCount, 1225);
  assert.equal(result.summary.pairAxisBuiltCount, 1225);
  assert.equal(result.summary.rankedCandidateCount, 1225);
  assert.equal(result.summary.hypothesisCount, 1225 * 2);
  assert.equal(result.pairs.length, 50);
  assert.ok(result.pairs.every((pair) => Number.isFinite(pair.score)));
  const combinations = result.pairs.map((pair) => [pair.leader, pair.follower].sort().join('\u0000'));
  assert.equal(new Set(combinations).size, combinations.length);
});

test('240 根短窗口优先保留训练段，Top 50 不会被固定验证窗清空', () => {
  const series = Array.from({ length: 50 }, (_, symbolIndex) => ({
    symbol: `SHORT${String(symbolIndex).padStart(2, '0')}`,
    bars: makeBars(`SHORT${String(symbolIndex).padStart(2, '0')}`, Array.from(
      { length: 300 },
      (_, index) => Math.sin(index * (0.17 + symbolIndex * 0.0013)) * 0.01 + Math.cos(index * 0.09) * 0.002,
    )),
  }));
  const result = runRollingResearch({
    series,
    config: { lookbackBars: 240, maxLagBars: 8, minOverlapBars: 32, trainRatio: 0.6, fdrQ: 1, permutations: 0, maxPairs: 50, minLagEdge: 0 },
    options: { folds: 1, trend: false, validationRatio: 0.2, rollStepBars: 48, seed: 20260807 },
  });
  assert.equal(result.summary.pairCombinationCount, 1225);
  assert.equal(result.summary.pairAxisBuiltCount, 1225);
  assert.equal(result.summary.rankedCandidateCount, 1225);
  assert.equal(result.pairs.length, 50);
  assert.ok(result.pairs.every((pair) => Number.isFinite(pair.score)));
});

test('滚动研究在不含 BTC 的市场池中保持 raw pair 口径', () => {
  const { leader, follower } = lagSeries();
  const result = runRollingResearch({
    series: [{ symbol: 'SOL', bars: makeBars('SOL', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }],
    config: { lookbackBars: 600, maxLagBars: 4, minOverlapBars: 120, fdrQ: 1, permutations: 0, trainRatio: .6, minLagEdge: .03, maxPairs: 10 },
    options: { folds: 2, rollStepBars: 60, seed: 31, trend: false, validationRatio: .2 },
  });
  assert.equal(result.summary.pairCombinationCount, 1);
  assert.ok(result.pairs.every((pair) => pair.returnBasis === 'raw'));
  assert.equal(result.summary.pairAxisBuiltCount, 1);
});
