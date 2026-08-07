import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runResearch, runRollingResearch } from '../backend/src/research/engine.js';
import { makeBars } from './helpers.js';
import { HOUR } from './helpers.js';

function lagSeries(): { leader: number[]; follower: number[] } {
  const leader = Array.from({ length: 700 }, (_, i) => Math.sin(i * 0.71) * 0.01 + Math.sin(i * 0.17) * 0.003);
  const follower = leader.map((_value, i) => i < 2 ? 0 : (leader[i - 2] ?? 0) * 0.9 + Math.sin(i * 1.9) * 0.0002);
  return { leader, follower };
}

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
  const values = Array.from({ length: 1800 }, (_, i) => Math.sin(i * 0.37) * 0.01);
  const result = runRollingResearch({
    series: [
      { symbol: 'BTC', bars: makeBars('BTC', values) },
      { symbol: 'ETH', bars: makeBars('ETH', values.map((value, i) => value * 0.8 + Math.cos(i * 0.11) * 0.0002)) },
    ],
    config: { lookbackBars: 720, maxLagBars: 4, minOverlapBars: 120, fdrQ: 0, permutations: 0, maxPairs: 10, minLagEdge: 2 },
    options: { folds: 3, rollStepBars: 60, seed: 19, trend: false, validationRatio: 0.2 },
  });
  assert.equal(result.folds.length, 3);
});

test('验证窗样本不足时淘汰候选，禁止回退训练结果（退化修复）', () => {
  const leader = Array.from({ length: 60 }, (_, i) => Math.sin(i * 0.9) * 0.01);
  const follower = leader.map((_v, i) => i < 2 ? 0 : (leader[i - 2] ?? 0) * 0.9 + Math.sin(i) * 0.0002);
  // trainRatio 极高使验证窗极小：即使训练窗能看出 lag，也不得入选。
  const result = runResearch({
    series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }],
    config: { lookbackBars: 60, maxLagBars: 3, minOverlapBars: 40, trainRatio: 0.9, fdrQ: 1, minLagEdge: 0.01, permutations: 0, maxPairs: 10 },
  });
  const hit = result.pairs.find((p) => p.leader === 'BTC' && p.follower === 'ETH');
  assert.equal(hit, undefined, '验证窗不足时必须淘汰候选');
  void HOUR;
});

test('严格检验无人通过时仍返回连续评分排行与验证状态', () => {
  const values = Array.from({ length: 700 }, (_, i) => Math.sin(i * 0.43) * 0.01);
  const result = runRollingResearch({
    series: [{ symbol: 'BTC', bars: makeBars('BTC', values) }, { symbol: 'ETH', bars: makeBars('ETH', values.map((value, i) => value * 0.7 + Math.cos(i) * 0.001)) }],
    config: { lookbackBars: 600, maxLagBars: 4, minOverlapBars: 120, fdrQ: 0, permutations: 0, maxPairs: 10, minLagEdge: 2 },
    options: { folds: 2, rollStepBars: 60, seed: 11, trend: false, validationRatio: 0.2 },
  });
  assert.equal(result.pairs.length, 2);
  assert.ok(result.pairs.every((pair) => pair.validationStatus === 'observed' && pair.statisticallyValidated === false));
  assert.ok(result.pairs.every((pair) => Number.isFinite(pair.score)));
  assert.ok(result.folds.length >= 1);
  assert.ok(result.summary.hypothesisCount > 0);
  assert.equal(result.summary.stableCandidateCount, 0);
  assert.equal(result.summary.rankedCandidateCount, 2);
  assert.ok(result.folds.every((fold) => fold.rankedCandidates === 2));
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

test('20 个完整标的始终形成 380 个有序评分候选，再按 score 截取 Top N', () => {
  const series = Array.from({ length: 20 }, (_, symbolIndex) => ({
    symbol: `S${symbolIndex}`,
    bars: makeBars(`S${symbolIndex}`, Array.from({ length: 720 }, (_, index) => Math.sin(index * (0.17 + symbolIndex * 0.003)) * 0.01)),
  }));
  const result = runRollingResearch({
    series,
    config: { lookbackBars: 600, maxLagBars: 3, minOverlapBars: 120, fdrQ: 0, permutations: 0, maxPairs: 10, minLagEdge: 2 },
    options: { folds: 2, rollStepBars: 60, seed: 23, trend: false, validationRatio: 0.2 },
  });
  assert.equal(result.summary.orderedPairCount, 380);
  assert.equal(result.summary.pairAxisBuiltCount, 380);
  assert.equal(result.summary.rankedCandidateCount, 380);
  assert.equal(result.pairs.length, 10);
  assert.ok(result.pairs.every((pair) => Number.isFinite(pair.score)));
});

test('滚动研究在不含 BTC 的市场池中保持 raw pair 口径', () => {
  const { leader, follower } = lagSeries();
  const result = runRollingResearch({
    series: [{ symbol: 'SOL', bars: makeBars('SOL', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }],
    config: { lookbackBars: 600, maxLagBars: 4, minOverlapBars: 120, fdrQ: 1, permutations: 0, trainRatio: .6, minLagEdge: .03, maxPairs: 10 },
    options: { folds: 2, rollStepBars: 60, seed: 31, trend: false, validationRatio: .2 },
  });
  assert.equal(result.summary.orderedPairCount, 2);
  assert.ok(result.pairs.every((pair) => pair.returnBasis === 'raw'));
  assert.equal(result.summary.pairAxisBuiltCount, 2);
});
