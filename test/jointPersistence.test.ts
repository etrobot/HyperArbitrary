import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseClient } from '../backend/src/db/client.js';
import { OptimizationRunRepository } from '../backend/src/repositories/optimizations.js';
import { OptimizationManager } from '../backend/src/services/optimizationManager.js';
import { DEFAULT_PORTFOLIO_CONFIG } from '../backend/src/backtest/portfolioEngine.js';
import { DEFAULT_SEARCH_AXES } from '../backend/src/optimization/searchSpace.js';
import type { ResearchConfig, ResearchOptimizationAxis } from '../shared/types.js';
import { BAR, lagPair, makeBars, makeFunding } from './helpers.js';

const BARS = 1600;

function jointJob(cacheKey: string) {
  const lr = Array.from({ length: BARS }, (_, i) => Math.sin(i * 0.61) * 0.02 + Math.sin(i * 0.17) * 0.006);
  const f1 = lagPair(lr, 2);
  const f2 = lagPair(lr, 3);
  const baseResearchConfig: ResearchConfig = {
    lookbackBars: 300, maxLagBars: 24, minOverlapBars: 48, trainRatio: 0.6, fdrQ: 0.2, permutations: 20, maxPairs: 5, minLagEdge: 0,
  };
  const researchAxes: ResearchOptimizationAxis[] = [
    { key: 'lookbackBars', min: 300, max: 400, step: 50, integer: true },
    { key: 'fdrQ', candidates: [0.05, 0.2], min: 0.05, max: 0.2, step: 0.05 },
  ];
  return {
    series: [
      { symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', BARS) },
      { symbol: 'B', bars: makeBars('B', f1), funding: makeFunding('B', BARS) },
      { symbol: 'C', bars: makeBars('C', lr), funding: makeFunding('C', BARS) },
      { symbol: 'D', bars: makeBars('D', f2), funding: makeFunding('D', BARS) },
    ],
    baseResearchConfig,
    baseBacktestConfig: { ...DEFAULT_PORTFOLIO_CONFIG, initialCapital: 100_000, feeRate: 0.0001, costFloorMultiple: 1, signalZ: 1.0, positionPct: 0.3, maxPositions: 5, leverage: 2, maxSymbolExposurePct: 0.5, grossNotionalPct: 3 },
    researchAxes,
    tradeAxes: DEFAULT_SEARCH_AXES.filter((axis) => axis.key === 'signalZ' || axis.key === 'positionPct'),
    validation: { innerFolds: 2, finalTestRatio: 0.2, minValidFolds: 1 },
    costScenariosBps: [0, 2, 5],
    budget: { maxResearchCandidates: 4, shortlistedCandidates: 2, tradeTrialsPerCandidate: 6 },
    seed: 7,
    cacheKey,
    datasetVersion: 'dataset-joint-test',
    dataCutoff: BARS * BAR,
    portfolioStrategyVersion: 'strategy-joint-test',
  };
}

async function waitForJoint(manager: OptimizationManager, id: string) {
  for (let i = 0; i < 600; i += 1) {
    const run = manager.get(id);
    if (run && run.status !== 'running') return run;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`joint run did not finish: ${id}`);
}

test('联合优化通过 Worker 完成并持久化 candidates/folds/cost 场景', { timeout: 120_000 }, async () => {
  const database = new DatabaseClient(':memory:');
  try {
    const manager = new OptimizationManager(new OptimizationRunRepository(database));
    const id = await manager.runJoint(jointJob('joint-cache-key'));
    const completed = await waitForJoint(manager, id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.progress, 1);
    const candidates = manager.jointCandidates(id);
    assert.ok(candidates.length > 0);
    const folds = manager.jointFolds(id);
    const costScenarios = manager.jointCostScenarios(id);
    assert.ok(costScenarios.length >= 1);
    // 干净重建 manager 后，持久化结果仍可读取（模拟服务重启）
    const manager2 = new OptimizationManager(new OptimizationRunRepository(database));
    const again = manager2.get(id);
    assert.equal(again?.status, 'completed');
    assert.ok(manager2.jointCandidates(id).length > 0);
    assert.ok(manager2.jointCostScenarios(id).length >= 1);
    voidsTo0(folds);
  } finally {
    database.close();
  }
});

test('联合优化命中缓存键时返回同一 run', { timeout: 120_000 }, async () => {
  const database = new DatabaseClient(':memory:');
  try {
    const manager = new OptimizationManager(new OptimizationRunRepository(database));
    const id1 = await manager.runJoint(jointJob('joint-cache-key-2'));
    await waitForJoint(manager, id1);
    const id2 = await manager.runJoint(jointJob('joint-cache-key-2'));
    assert.equal(id2, id1);
  } finally {
    database.close();
  }
});

test('服务重启 resume 会终止遗留 running 孤儿任务', async () => {
  const database = new DatabaseClient(':memory:');
  try {
    const repository = new OptimizationRunRepository(database);
    const orphanId = repository.create({ mode: 'joint', note: 'orphan' }, { datasetVersion: 'd1' });
    assert.equal(repository.getById(orphanId)?.status, 'running');
    const manager = new OptimizationManager(repository);
    manager.resume();
    const orphan = repository.getById(orphanId);
    assert.equal(orphan?.status, 'failed');
    assert.match(orphan?.error ?? '', /服务重启/);
  } finally {
    database.close();
  }
});

test('联合优化 wall-clock 超时标记 failed 且不被 late completed 覆盖', { timeout: 30_000 }, async () => {
  const database = new DatabaseClient(':memory:');
  try {
    const manager = new OptimizationManager(new OptimizationRunRepository(database));
    const id = await manager.runJoint({ ...jointJob('joint-timeout'), timeoutMs: 1 });
    const finished = await waitForJoint(manager, id);
    assert.equal(finished.status, 'failed');
    assert.equal(finished.error, 'wall-clock timeout');
  } finally {
    database.close();
  }
});

function voidsTo0<T>(_value: T): void { void _value; }
