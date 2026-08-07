import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { HOUR, lagPair, makeBars, syntheticPair } from './helpers.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { MarketHistoryRepository, type HistoryIngestService } from '../backend/src/services/klineIngest.js';
import { ResearchRunTaskRepository, BacktestRunTaskRepository } from '../backend/src/repositories/runs.js';
import { createBacktestRouter, createResearchRouter } from '../backend/src/api/research.js';

async function withServer<T>(work: (base: string, history: MarketHistoryRepository, backfillCalls: () => number) => Promise<T>): Promise<T> {
  const database = new DatabaseClient(':memory:');
  const history = new MarketHistoryRepository(database);
  let backfillCalls = 0;
  const ingest = { backfillSymbols: async () => { backfillCalls += 1; return []; } } as unknown as HistoryIngestService;
  const researchRepo = new ResearchRunTaskRepository(database);
  const backtestRepo = new BacktestRunTaskRepository(database);
  const app = express();
  app.use(express.json());
  app.use('/api/research', createResearchRouter(history, ingest, undefined, researchRepo));
  app.use('/api/backtest', createBacktestRouter(history, ingest, backtestRepo));
  const server = app.listen(0);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  try {
    return await work(`http://127.0.0.1:${address.port}`, history, () => backfillCalls);
  } finally {
    server.close();
    database.close();
  }
}

async function waitForRun(base: string, path: string, id: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 240; i += 1) {
    const response = await fetch(`${base}${path}/${id}`);
    const run = await response.json() as Record<string, unknown>;
    if (run.status !== 'running') return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`run did not finish: ${path}/${id}`);
}

test('正式研究和回测不提供旧同步入口', async () => {
  await withServer(async (base) => {
    const [research, backtest] = await Promise.all([
      fetch(`${base}/api/research`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${base}/api/backtest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
    ]);
    assert.equal(research.status, 404);
    assert.equal(backtest.status, 404);
  });
});

test('研究任务 API 返回 202，完成后同一 cutoff 命中缓存且 backfill false 不采集', async () => {
  await withServer(async (base, history, backfillCalls) => {
    const leader = Array.from({ length: 100 }, (_, i) => Math.sin(i * 0.61) * 0.01);
    const follower = lagPair(leader, 2);
    const startTime = 0;
    const endTime = 100 * HOUR;
    history.saveCandles([...makeBars('A', leader), ...makeBars('B', follower)]);
    const config = { lookbackBars: 80, maxLagBars: 2, minOverlapBars: 20, trainRatio: .6, fdrQ: 1, permutations: 0, maxPairs: 2, minLagEdge: 0 };
    const options = { folds: 1, trend: false, validationRatio: .2, rollStepBars: 24 };
    const response = await fetch(`${base}/api/research/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbols: ['A', 'B'], startTime, endTime, backfill: false, config, options }),
    });
    assert.equal(response.status, 202);
    const first = await response.json() as { id: string; status: string };
    assert.equal(first.status, 'running');
    assert.equal(backfillCalls(), 0);
    const completed = await waitForRun(base, '/api/research/runs', first.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.stage, 'completed');
    const researchResult = completed.result as { strategyVersion?: string; featureEngineVersion?: string; trendConfigVersion?: string; dataCutoff?: number };
    assert.ok(researchResult.strategyVersion);
    assert.ok(researchResult.featureEngineVersion);
    assert.ok(researchResult.trendConfigVersion);
    assert.equal(researchResult.dataCutoff, endTime);
    const latestResponse = await fetch(`${base}/api/research/runs/latest`);
    assert.equal(latestResponse.status, 200);
    const latest = await latestResponse.json() as { id?: string; result?: { dataCutoff?: number } };
    assert.equal(latest.id, first.id);
    assert.equal(latest.result?.dataCutoff, endTime);

    const cachedResponse = await fetch(`${base}/api/research/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbols: ['A', 'B'], startTime, endTime, backfill: false, config, options }),
    });
    assert.equal(cachedResponse.status, 200);
    const cached = await cachedResponse.json() as { id: string; cacheHit?: boolean };
    assert.equal(cached.id, first.id);
    assert.equal(cached.cacheHit, true);
  });
});

test('回测任务 API 返回 202，完成后命中缓存且 cutoff 变化隔离', async () => {
  const database = new DatabaseClient(':memory:');
  const history = new MarketHistoryRepository(database);
  const ingest = { backfillSymbols: async () => [] } as unknown as HistoryIngestService;
  const backtestRepo = new BacktestRunTaskRepository(database);
  const app = express();
  app.use(express.json());
  app.use('/api/backtest', createBacktestRouter(history, ingest, backtestRepo));
  const server = app.listen(0);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const leader = Array.from({ length: 80 }, (_, i) => Math.sin(i * 0.61) * 0.01);
    const follower = lagPair(leader, 2);
    history.saveCandles([...makeBars('A', leader), ...makeBars('B', follower)]);
    const pair = syntheticPair('A', 'B', leader, follower, 2);
    const body = { pairs: [pair], startTime: 0, endTime: 80 * HOUR, backfill: false, config: { signalZ: 100, trendFilter: 'off' } };

    const firstResponse = await fetch(`${base}/api/backtest/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(firstResponse.status, 202);
    const first = await firstResponse.json() as { id: string; status: string };
    const completed = await waitForRun(base, '/api/backtest/runs', first.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.stage, 'completed');
    const latestResponse = await fetch(`${base}/api/backtest/runs/latest`);
    assert.equal(latestResponse.status, 200);
    const latest = await latestResponse.json() as { id?: string; result?: { featureEngineVersion?: string } };
    assert.equal(latest.id, first.id);
    assert.match(latest.result?.featureEngineVersion ?? '', /polars/i);

    const cachedResponse = await fetch(`${base}/api/backtest/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(cachedResponse.status, 200);
    const cached = await cachedResponse.json() as { id: string; cacheHit?: boolean };
    assert.equal(cached.id, first.id);
    assert.equal(cached.cacheHit, true);

    const isolatedResponse = await fetch(`${base}/api/backtest/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, endTime: 79 * HOUR }) });
    assert.equal(isolatedResponse.status, 202);
    const isolated = await isolatedResponse.json() as { id: string };
    assert.notEqual(isolated.id, first.id);
    const isolatedRun = await waitForRun(base, '/api/backtest/runs', isolated.id);
    assert.equal(isolatedRun.status, 'completed');
    const backtestResult = isolatedRun.result as { strategyVersion?: string; featureEngineVersion?: string; trendConfigVersion?: string; dataCutoff?: number };
    assert.ok(backtestResult.strategyVersion);
    assert.ok(backtestResult.featureEngineVersion);
    assert.ok(backtestResult.trendConfigVersion);
  } finally {
    server.close();
    database.close();
  }
});

test('回测在 Worker 启动前拒绝 bar 数不足的行情', async () => {
  await withServer(async (base, history, backfillCalls) => {
    const leader = Array.from({ length: 10 }, (_, i) => Math.sin(i * 0.61) * 0.01);
    const follower = lagPair(leader, 2);
    history.saveCandles([...makeBars('A', leader), ...makeBars('B', follower)]);
    const pair = syntheticPair('A', 'B', leader, follower, 2);
    const response = await fetch(`${base}/api/backtest/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairs: [pair], startTime: 0, endTime: 10 * HOUR, backfill: false }),
    });
    assert.equal(response.status, 422);
    const body = await response.json() as { readiness?: { ready?: boolean; symbols?: Array<{ enoughBars?: boolean }> } };
    assert.equal(body.readiness?.ready, false);
    assert.ok(body.readiness?.symbols?.every((item) => item.enoughBars === false));
    assert.equal(backfillCalls(), 0);
  });
});
