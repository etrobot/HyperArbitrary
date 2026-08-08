import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_RESEARCH_CONFIG } from '../backend/src/research/engine.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { ResearchRunRepository } from '../backend/src/repositories/pairs.js';
import { BacktestRunTaskRepository, ResearchRunTaskRepository } from '../backend/src/repositories/runs.js';
import type { ResearchResult } from '../shared/types.js';

function result(strategyVersion: string): ResearchResult {
  return {
    config: DEFAULT_RESEARCH_CONFIG,
    generatedAt: '2026-08-06T00:00:00.000Z',
    summary: { universeCount: 2, eligibleCount: 2, pairCount: 0, hypothesisCount: 0, fdrPassedCount: 0, survivorBias: true },
    pairs: [],
    strategyVersion,
    featureEngineVersion: 'market-frame-polars-v1',
    datasetVersion: 'dataset-cache-test',
    dataCutoff: 100,
    seed: 1,
    trendConfigVersion: 'trend-cache-fixture-v1',
  };
}

test('Paper research cache 只命中 completed 且策略版本匹配的结果', () => {
  const database = new DatabaseClient(':memory:');
  try {
    const repository = new ResearchRunRepository(database);
    repository.save(DEFAULT_RESEARCH_CONFIG, result('obsolete-research-v1'));
    assert.equal(repository.latest(60_000, DEFAULT_RESEARCH_CONFIG, { strategyVersion: 'lead-lag-research-v2', datasetVersion: 'dataset-cache-test', dataCutoff: 100 }), null);
    const id = repository.save(DEFAULT_RESEARCH_CONFIG, result('lead-lag-research-v2'));
    assert.equal(repository.latest(60_000, DEFAULT_RESEARCH_CONFIG, { strategyVersion: 'lead-lag-research-v2', datasetVersion: 'dataset-cache-test', dataCutoff: 100 })?.id, id);
    assert.equal(repository.latest(60_000, DEFAULT_RESEARCH_CONFIG, { strategyVersion: 'lead-lag-research-v2', datasetVersion: 'other-dataset', dataCutoff: 100 }), null);
    assert.equal(repository.latest(60_000, DEFAULT_RESEARCH_CONFIG, { strategyVersion: 'lead-lag-research-v2', datasetVersion: 'dataset-cache-test', dataCutoff: 101 }), null);
  } finally {
    database.close();
  }
});

test('任务缓存键即使相同也不会跨策略版本命中', () => {
  const database = new DatabaseClient(':memory:');
  try {
    const research = new ResearchRunTaskRepository(database);
    const backtest = new BacktestRunTaskRepository(database);
    const oldResearch = research.create({ config: {}, cacheKey: 'same-key', strategyVersion: 'obsolete' });
    research.updateStatus(oldResearch, { status: 'completed', progress: 1, stage: 'completed', result: { strategyVersion: 'obsolete', pairs: [] } });
    const oldBacktest = backtest.create({ config: {}, cacheKey: 'same-key', strategyVersion: 'obsolete' });
    backtest.updateStatus(oldBacktest, { status: 'completed', progress: 1, stage: 'completed', result: { strategyVersion: 'obsolete', trades: [] } });
    assert.equal(research.findByCacheKey('same-key', 'completed', 'current'), null);
    assert.equal(backtest.findByCacheKey('same-key', 'current'), null);

    const currentResearch = research.create({ config: {}, cacheKey: 'same-key', strategyVersion: 'current' });
    research.updateStatus(currentResearch, { status: 'completed', progress: 1, stage: 'completed', result: { strategyVersion: 'current', pairs: [] } });
    const currentBacktest = backtest.create({ config: {}, cacheKey: 'same-key', strategyVersion: 'current' });
    backtest.updateStatus(currentBacktest, { status: 'completed', progress: 1, stage: 'completed', result: { strategyVersion: 'current', trades: [] } });
    assert.equal(research.findByCacheKey('same-key', 'completed', 'current')?.id, currentResearch);
    assert.equal(backtest.findByCacheKey('same-key', 'current')?.id, currentBacktest);
  } finally {
    database.close();
  }
});

test('latest 也校验结果 JSON 内的策略版本，旧 warning 结果不会恢复', () => {
  const database = new DatabaseClient(':memory:');
  try {
    const repository = new ResearchRunTaskRepository(database);
    const id = repository.create({ config: {}, strategyVersion: 'current' });
    repository.updateStatus(id, { status: 'completed', progress: 1, stage: 'completed', result: { strategyVersion: 'obsolete', pairs: [] } });
    assert.equal(repository.latestCompleted('current'), null);
  } finally {
    database.close();
  }
});
