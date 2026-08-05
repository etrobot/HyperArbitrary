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
});

test('滚动研究同一 seed 结果可复现', () => {
  const { leader, follower } = lagSeries();
  const opts = { folds: 2, rollStepBars: 80, seed: 7, trend: false, validationRatio: 0.2 };
  const config = { lookbackBars: 600, maxLagBars: 4, minOverlapBars: 120, fdrQ: 1, permutations: 0, trainRatio: 0.6, minLagEdge: 0.03, maxPairs: 10 };
  const a = runRollingResearch({ series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }], config, options: opts });
  const b = runRollingResearch({ series: [{ symbol: 'BTC', bars: makeBars('BTC', leader) }, { symbol: 'ETH', bars: makeBars('ETH', follower) }], config, options: opts });
  assert.deepEqual(a.pairs.map((p) => [p.pairId, p.score]), b.pairs.map((p) => [p.pairId, p.score]));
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
