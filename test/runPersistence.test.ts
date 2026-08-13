import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { DatabaseClient } from '../backend/src/db/client.js';
import { SCHEMA_VERSION } from '../backend/src/db/schema.js';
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

test('旧 schema 明确拒绝启动，不做开发期兼容迁移', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyperarbitrary-old-schema-'));
  const path = join(directory, 'runs.db');
  try {
    const oldDatabase = new DatabaseSync(path);
    oldDatabase.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '14');
    `);
    oldDatabase.close();
    assert.throws(
      () => new DatabaseClient(path),
      new RegExp(`当前代码需要 ${SCHEMA_VERSION}.*不提供向后兼容迁移`),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('即使 schema 版本号相同，旧 interval candle 表也拒绝启动', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyperarbitrary-old-candle-'));
  const path = join(directory, 'runs.db');
  try {
    const oldDatabase = new DatabaseSync(path);
    oldDatabase.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '15');
      INSERT INTO schema_meta (key, value) VALUES ('candle_interval', '15m');
      CREATE TABLE candles (symbol TEXT, timestamp INTEGER, interval TEXT);
    `);
    oldDatabase.close();
    assert.throws(() => new DatabaseClient(path), /candle 周期元数据|旧周期\/旧字段结构/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('当前 schema 缺少 5m/1d 元数据或独立日 K 表时拒绝补建', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyperarbitrary-incomplete-schema-'));
  const missingMetadataPath = join(directory, 'missing-metadata.db');
  const missingDailyTablePath = join(directory, 'missing-daily-table.db');
  try {
    const missingMetadata = new DatabaseSync(missingMetadataPath);
    missingMetadata.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '15');
    `);
    missingMetadata.close();
    assert.throws(() => new DatabaseClient(missingMetadataPath), /缺少当前 candle 周期元数据（5m\/1d）/);

    const missingDailyTable = new DatabaseSync(missingDailyTablePath);
    missingDailyTable.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '15');
      INSERT INTO schema_meta (key, value) VALUES ('candle_interval', '5m');
      INSERT INTO schema_meta (key, value) VALUES ('daily_candle_interval', '1d');
      CREATE TABLE candles (
        symbol TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        close_timestamp INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        estimated_notional_volume REAL NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (symbol, timestamp)
      );
    `);
    missingDailyTable.close();
    assert.throws(() => new DatabaseClient(missingDailyTablePath), /缺少当前 daily_candles 表/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
