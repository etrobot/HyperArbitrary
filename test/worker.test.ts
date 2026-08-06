import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInWorker } from '../backend/src/services/workerRunner.js';
import { makeBars } from './helpers.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { OptimizationRunRepository } from '../backend/src/repositories/optimizations.js';
import { OptimizationManager } from '../backend/src/services/optimizationManager.js';
import { DEFAULT_PORTFOLIO_CONFIG } from '../backend/src/backtest/portfolioEngine.js';
import { DEFAULT_SEARCH_AXES } from '../backend/src/optimization/searchSpace.js';
import { HOUR, lagPair, makeFunding, syntheticPair } from './helpers.js';

test('研究任务通过 Worker 执行并返回可序列化结果', async () => {
  const returns = Array.from({ length: 100 }, (_, i) => Math.sin(i * 0.7) * 0.01);
  const result = await runInWorker('researchWorker', {
    series: [{ symbol: 'BTC', bars: makeBars('BTC', returns) }, { symbol: 'ETH', bars: makeBars('ETH', returns) }],
    config: { lookbackBars: 80, maxLagBars: 2, minOverlapBars: 20, trainRatio: .6, fdrQ: 1, permutations: 0, maxPairs: 2, minLagEdge: 0 },
    options: { folds: 1, trend: false, validationRatio: .2 },
  }) as { rolling: boolean };
  assert.equal(result.rolling, true);
});

function optimizationJob(cacheKey: string) {
  const leader = Array.from({ length: 90 }, (_, i) => Math.sin(i * 0.61) * 0.01 + Math.sin(i * 0.17) * 0.003);
  const follower = lagPair(leader, 2);
  return {
    pairs: [syntheticPair('A', 'B', leader, follower, 2)],
    series: [
      { symbol: 'A', bars: makeBars('A', leader), funding: makeFunding('A', 90) },
      { symbol: 'B', bars: makeBars('B', follower), funding: makeFunding('B', 90) },
    ],
    baseConfig: { ...DEFAULT_PORTFOLIO_CONFIG, signalZ: 1, costFloorMultiple: 1 },
    axes: DEFAULT_SEARCH_AXES.filter((axis) => axis.key === 'signalZ'),
    options: { targetMaxTrials: 20, coordinateMaxIter: 1, multiStartSeeds: 1, sensitivityNeighborSteps: 2 },
    cacheKey,
    datasetVersion: 'dataset-worker-test',
    dataCutoff: 90 * HOUR,
    strategyVersion: 'strategy-worker-test',
  };
}

async function waitForOptimization(manager: OptimizationManager, id: string) {
  for (let i = 0; i < 240; i += 1) {
    const run = manager.get(id);
    if (run && run.status !== 'running') return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`optimization run did not finish: ${id}`);
}

test('优化任务通过 Worker 完成、命中缓存且共享版本键', async () => {
  const database = new DatabaseClient(':memory:');
  try {
    const manager = new OptimizationManager(new OptimizationRunRepository(database));
    const job = optimizationJob('optimization-cache-key');
    const id = await manager.run(job);
    assert.equal(manager.get(id)?.status, 'running');
    const completed = await waitForOptimization(manager, id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.stage, 'completed');
    assert.equal(completed.progress, 1);
    assert.ok(completed.result?.trials.length);
    assert.equal(await manager.run(job), id);
  } finally {
    database.close();
  }
});

test('排队中的优化任务取消后保持 cancelled，不会被 Worker 完成回调覆盖', async () => {
  const database = new DatabaseClient(':memory:');
  try {
    const manager = new OptimizationManager(new OptimizationRunRepository(database));
    const firstPromise = manager.run(optimizationJob('optimization-first'));
    const secondId = await manager.run(optimizationJob('optimization-second'));
    manager.cancel(secondId);
    const firstId = await firstPromise;
    const first = await waitForOptimization(manager, firstId);
    const second = await waitForOptimization(manager, secondId);
    assert.equal(first.status, 'completed');
    assert.equal(second.status, 'cancelled');
    assert.equal(second.stage, 'cancelled');
    assert.equal(second.result, null);
  } finally {
    database.close();
  }
});

test('优化任务失败时保留已完成进度并记录 stage/error', () => {
  const database = new DatabaseClient(':memory:');
  try {
    const repository = new OptimizationRunRepository(database);
    const id = repository.create({}, { cacheKey: 'failed-progress-test' });
    repository.updateProgress(id, 0.6);
    repository.updateStatus(id, { status: 'failed', stage: 'worker', error: 'synthetic failure' });
    const state = repository.getById(id);
    assert.equal(state?.status, 'failed');
    assert.equal(state?.progress, 0.6);
    assert.equal(state?.stage, 'worker');
    assert.equal(state?.error, 'synthetic failure');
  } finally {
    database.close();
  }
});
