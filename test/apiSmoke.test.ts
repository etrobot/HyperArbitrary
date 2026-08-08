import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync } from 'node:fs';

const DB_PATH = join(tmpdir(), `hyperarbitrary-smoke-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
process.env.DATABASE_PATH = DB_PATH;
process.env.PAPER_TRADING_ENABLED = 'false';

const { createApp, createServices } = await import('../backend/src/app.js');

async function withServer<T>(work: (base: string, services: ReturnType<typeof createServices>) => Promise<T>): Promise<T> {
  const services = createServices();
  const app = createApp(services);
  const server = app.listen(0);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  try {
    return await work(base, services);
  } finally {
    server.close();
    services.database.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { unlinkSync(DB_PATH + suffix); } catch { /* already gone */ }
    }
  }
}

test('API 装配可启动，健康检查与路由挂载正常', async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const body = await health.json() as { service?: string };
    assert.equal(body.service, 'hyperarbitrary');

    const missing = await fetch(`${base}/api/optimization/runs/does-not-exist`);
    assert.equal(missing.status, 404);

    const latestPipeline = await fetch(`${base}/api/pipeline/runs/latest`);
    assert.equal(latestPipeline.status, 200);
    assert.equal(await latestPipeline.json(), null);

    const [latestResearch, latestBacktest] = await Promise.all([
      fetch(`${base}/api/research/runs/latest`),
      fetch(`${base}/api/backtest/runs/latest`),
    ]);
    assert.equal(latestResearch.status, 200);
    assert.equal(latestBacktest.status, 200);
    assert.equal(await latestResearch.json(), null);
    assert.equal(await latestBacktest.json(), null);

    const coverage = await fetch(`${base}/api/data/coverage?days=7`);
    // 无市场数据时返回 500（无快照），而不是进程崩溃；健康检查仍可用。
    assert.ok([200, 500].includes(coverage.status));

    // 异步回补任务路由已挂载
    const missingRun = await fetch(`${base}/api/data/backfill/runs/does-not-exist`);
    assert.equal(missingRun.status, 404);

    const removedSyncBackfill = await fetch(`${base}/api/data/backfill`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(removedSyncBackfill.status, 404);

    const walkForward = await fetch(`${base}/api/walk-forward-backtest/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ startTime: 0, endTime: 2 * 24 * 60 * 60 * 1000, marketUniverseMode: 'recorded_snapshot', fallbackPolicy: 'strict', backfill: false }),
    });
    assert.equal(walkForward.status, 202);
    const created = await walkForward.json() as { id: string };
    type WalkResponse = { status: string; result?: { selections?: unknown[] } };
    let final: WalkResponse | undefined;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const response = await fetch(`${base}/api/walk-forward-backtest/runs/${created.id}`);
      final = await response.json() as WalkResponse;
      if (final.status !== 'queued' && final.status !== 'running') break;
    }
    assert.equal(final?.status, 'failed');
    assert.equal(final?.result?.selections?.length, 2);
    const latestWalkForward = await fetch(`${base}/api/walk-forward-backtest/runs/latest`);
    assert.equal(latestWalkForward.status, 200);
    const restored = await latestWalkForward.json() as { id?: string; status?: string; result?: { selections?: unknown[] } };
    assert.equal(restored.id, created.id);
    assert.equal(restored.status, 'failed');
    assert.equal(restored.result?.selections?.length, 2);
    const universes = await fetch(`${base}/api/walk-forward-backtest/runs/${created.id}/universes`);
    assert.equal(universes.status, 200);
  });
});

test('联合优化预算估算与 joint 请求校验', async () => {
  await withServer(async (base, _services) => {
    const estimate = await fetch(`${base}/api/optimization/estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'joint', preset: 'standard', validation: { innerFolds: 3, minValidFolds: 2 } }),
    });
    assert.equal(estimate.status, 200);
    const est = await estimate.json() as { preset: string; estimatedBacktests: number; allowed: boolean };
    assert.equal(est.preset, 'standard');
    assert.ok(est.allowed);
    assert.ok(est.estimatedBacktests > 0);

    // joint 模式市场池不足 3 个合约时返回 400
    const tooFew = await fetch(`${base}/api/optimization/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'joint', symbols: ['A', 'B'], backfill: false, startTime: 0, endTime: 24 * 60 * 60 * 1000 }),
    });
    assert.equal(tooFew.status, 400);

    // 禁止 current_top50 默认回填（幸存者偏差）
    const survivor = await fetch(`${base}/api/optimization/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'joint', marketUniverseMode: 'current_top50', backfill: false, startTime: 0, endTime: 24 * 60 * 60 * 1000 }),
    });
    assert.equal(survivor.status, 400);

    // trade_only 模式仍要求至少两个合约的配对
    const tradeOnlyEmpty = await fetch(`${base}/api/optimization/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'trade_only', pairs: [], backfill: false }),
    });
    assert.equal(tradeOnlyEmpty.status, 400);
  });
});

test('不存在的联合优化运行返回 404', async () => {
  await withServer(async (base) => {
    const candidates = await fetch(`${base}/api/optimization/runs/does-not-exist/candidates`);
    assert.equal(candidates.status, 404);
    const folds = await fetch(`${base}/api/optimization/runs/does-not-exist/folds`);
    assert.equal(folds.status, 404);
    const cost = await fetch(`${base}/api/optimization/runs/does-not-exist/cost-scenarios`);
    assert.equal(cost.status, 404);
  });
});
