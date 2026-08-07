import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { DatabaseClient } from '../backend/src/db/client.js';
import { BacktestRunTaskRepository, ResearchRunTaskRepository } from '../backend/src/repositories/runs.js';

test('研究和回测完成结果写入 SQLite，服务重启后 latest 仍可读取', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyperarbitrary-runs-'));
  const path = join(directory, 'runs.db');
  const researchResult = { kind: 'research', pairs: [{ pairId: 'A->B:1' }], featureEngineVersion: 'market-frame-polars-v3-open-return-funding' };
  const backtestResult = { kind: 'backtest', trades: [{ pairId: 'A->B:1' }], featureEngineVersion: 'backtest-context-polars-v2' };
  try {
    let database = new DatabaseClient(path);
    const research = new ResearchRunTaskRepository(database);
    const backtest = new BacktestRunTaskRepository(database);
    const researchId = research.create({ config: { symbols: ['A', 'B'] }, strategyVersion: 'research-v1' });
    const backtestId = backtest.create({ config: { pairs: ['A->B:1'] }, strategyVersion: 'backtest-v1' });
    research.updateStatus(researchId, { status: 'completed', progress: 1, stage: 'completed', result: researchResult });
    backtest.updateStatus(backtestId, { status: 'completed', progress: 1, stage: 'completed', result: backtestResult });
    // A damaged completed row must not hide the last valid result on restart.
    const corruptResearchId = research.create({ config: { symbols: ['corrupt'] } });
    research.updateStatus(corruptResearchId, { status: 'completed', progress: 1, stage: 'completed', result: { ignored: true } });
    database.db.prepare("UPDATE research_runs SET created_at = ?, result_json = ? WHERE id = ?").run(Date.now() + 1_000, '{not-json', corruptResearchId);
    const corruptBacktestId = backtest.create({ config: { pairs: ['corrupt'] } });
    backtest.updateStatus(corruptBacktestId, { status: 'completed', progress: 1, stage: 'completed', result: { ignored: true } });
    database.db.prepare("UPDATE backtest_runs SET created_at = ?, result_json = ? WHERE id = ?").run(Date.now() + 1_000, '{not-json', corruptBacktestId);
    database.close();

    database = new DatabaseClient(path);
    try {
      const restoredResearch = new ResearchRunTaskRepository(database).latestCompleted();
      const restoredBacktest = new BacktestRunTaskRepository(database).latestCompleted();
      assert.equal(restoredResearch?.id, researchId);
      assert.deepEqual(restoredResearch?.result, researchResult);
      assert.deepEqual(restoredResearch?.config, { symbols: ['A', 'B'] });
      assert.equal(restoredBacktest?.id, backtestId);
      assert.deepEqual(restoredBacktest?.result, backtestResult);
      assert.deepEqual(restoredBacktest?.config, { pairs: ['A->B:1'] });
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('旧 v3 运行库先迁移任务列，再创建 latest 索引', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyperarbitrary-old-runs-'));
  const path = join(directory, 'runs.db');
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3');
      CREATE TABLE research_runs (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, config_json TEXT NOT NULL, result_json TEXT NOT NULL);
      CREATE TABLE backtest_runs (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, config_json TEXT NOT NULL, result_json TEXT NOT NULL);
    `);
    legacy.close();

    const database = new DatabaseClient(path);
    try {
      assert.equal(database.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value, '12');
      assert.ok(database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'research_runs_latest_idx'").get());
      assert.ok(database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'backtest_runs_latest_idx'").get());
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
