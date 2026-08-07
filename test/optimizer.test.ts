import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runOptimization } from '../backend/src/optimization/optimizer.js';
import { DEFAULT_PORTFOLIO_CONFIG } from '../backend/src/backtest/portfolioEngine.js';
import { DEFAULT_SEARCH_AXES, applyParams } from '../backend/src/optimization/searchSpace.js';
import { BAR, lagPair, makeBars, makeFunding, syntheticPair } from './helpers.js';
import { PORTFOLIO_STRATEGY_VERSION } from '../shared/constants.js';

function leaderReturns(): number[] {
  return Array.from({ length: 700 }, (_, i) => Math.sin(i * 0.61) * 0.01 + Math.sin(i * 0.17) * 0.003);
}

function buildInput() {
  const lr = leaderReturns();
  const f1 = lagPair(lr, 2);
  const f2 = lagPair(lr, 3);
  const pairs = [syntheticPair('A', 'B', lr, f1, 2), syntheticPair('C', 'D', lr, f2, 3)];
  const series = [
    { symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', 700) },
    { symbol: 'B', bars: makeBars('B', f1), funding: makeFunding('B', 700) },
    { symbol: 'C', bars: makeBars('C', lr), funding: makeFunding('C', 700) },
    { symbol: 'D', bars: makeBars('D', f2), funding: makeFunding('D', 700) },
  ];
  const baseConfig = { ...DEFAULT_PORTFOLIO_CONFIG, initialCapital: 100_000, feeRate: 0.0001, costFloorMultiple: 1, signalZ: 1.0, positionPct: 0.2, maxPositions: 3 };
  return { pairs, series, baseConfig };
}

test('寻优返回推荐参数、样本内外对照与敏感度；同 seed 可复现', () => {
  const input = buildInput();
  const axes = DEFAULT_SEARCH_AXES.filter((a) => a.key === 'signalZ' || a.key === 'positionPct');
  const a = runOptimization({ ...input, axes, options: { targetMaxTrials: 40, sensitivityNeighborSteps: 3, coordinateMaxIter: 2 } });
  const b = runOptimization({ ...input, axes, options: { targetMaxTrials: 40, sensitivityNeighborSteps: 3, coordinateMaxIter: 2 } });
  assert.ok(a.best !== undefined);
  // 确定性：同 seed 同候选 -> 同推荐参数
  assert.deepEqual(a.best.signalZ, b.best.signalZ);
  assert.deepEqual(a.best.positionPct, b.best.positionPct);
  assert.ok(a.trials.length > 0);
  assert.equal(a.sensitivity.axes.length, axes.length);
  // 推荐参数落在合法域内（经 clamp）
  const applied = applyParams(input.baseConfig, a.best as unknown as Record<string, number>, axes);
  assert.ok(Number.isFinite(applied.signalZ));
  // 样本外目标应可解释（数值有限）
  assert.ok(Number.isFinite(a.bestValidation.objective));
  assert.ok(Number.isFinite(a.test.objective));
  assert.equal(a.config.strategyVersion, PORTFOLIO_STRATEGY_VERSION);
});

test('寻优缓存命中：相同参数组合不重复评估', () => {
  const input = buildInput();
  const axes = DEFAULT_SEARCH_AXES.filter((a) => a.key === 'signalZ');
  const result = runOptimization({ ...input, axes, options: { targetMaxTrials: 20 } });
  // 敏感度复用最佳参数时必然触发缓存
  assert.ok(result.trials.some((t) => t.cacheHit));
});

test('寻优切分严格使用 dataCutoff 前的 Context 时间轴', () => {
  const full = buildInput();
  const cutoff = 500 * BAR;
  const truncated = {
    ...full,
    series: full.series.map((series) => ({
      ...series,
      bars: series.bars.filter((bar) => bar.timestamp < cutoff),
      funding: series.funding?.filter((row) => row.timestamp < cutoff),
    })),
  };
  const options = { targetMaxTrials: 20, coordinateMaxIter: 1, multiStartSeeds: 1, sensitivityNeighborSteps: 2 };
  const axes = DEFAULT_SEARCH_AXES.filter((a) => a.key === 'signalZ');
  const withFutureRows = runOptimization({ ...full, axes, dataCutoff: cutoff, options });
  const withoutFutureRows = runOptimization({ ...truncated, axes, dataCutoff: cutoff, options });
  assert.deepEqual(withFutureRows.best, withoutFutureRows.best);
  assert.deepEqual(withFutureRows.bestValidation, withoutFutureRows.bestValidation);
  assert.deepEqual(withFutureRows.test, withoutFutureRows.test);
});

test('寻优参数选择不读取测试窗的 pair 特征', () => {
  const input = buildInput();
  const testStart = 560 * BAR;
  const withChangedTest = {
    ...input,
    series: input.series.map((series) => ({
      ...series,
      bars: series.bars.map((bar) => bar.timestamp >= testStart ? { ...bar, close: bar.close * 10 } : bar),
    })),
  };
  const options = { targetMaxTrials: 20, coordinateMaxIter: 1, multiStartSeeds: 1, sensitivityNeighborSteps: 2 };
  const axes = DEFAULT_SEARCH_AXES.filter((axis) => axis.key === 'signalZ');
  const baseline = runOptimization({ ...input, axes, dataCutoff: 700 * BAR, options });
  const changed = runOptimization({ ...withChangedTest, axes, dataCutoff: 700 * BAR, options });
  assert.deepEqual(changed.best, baseline.best);
  assert.deepEqual(changed.bestValidation, baseline.bestValidation);
  assert.deepEqual(changed.trials.map((trial) => ({ params: trial.params, inSample: trial.inSample, validation: trial.validation })), baseline.trials.map((trial) => ({ params: trial.params, inSample: trial.inSample, validation: trial.validation })));
});
