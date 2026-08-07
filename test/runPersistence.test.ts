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
      assert.equal(database.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value, '13');
      assert.ok(database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'research_runs_latest_idx'").get());
      assert.ok(database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'backtest_runs_latest_idx'").get());
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('v12 的 15m 数据迁移到 5m schema 时保留旧 K 线并换算 Paper bar 计数', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyperarbitrary-interval-migration-'));
  const path = join(directory, 'interval.db');
  try {
    new DatabaseClient(path).close();
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      DROP INDEX IF EXISTS candles_symbol_time_idx;
      DROP INDEX IF EXISTS candles_interval_symbol_time_idx;
      ALTER TABLE candles RENAME TO candles_v13;
      CREATE TABLE candles (
        symbol TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        close_timestamp INTEGER NOT NULL,
        interval TEXT NOT NULL DEFAULT '15m',
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        estimated_notional_volume REAL NOT NULL,
        source TEXT NOT NULL DEFAULT 'hyperliquid-candle',
        PRIMARY KEY (symbol, timestamp, interval)
      );
      INSERT INTO candles SELECT * FROM candles_v13;
      DROP TABLE candles_v13;
      CREATE INDEX candles_symbol_time_idx ON candles(symbol, timestamp);
      CREATE INDEX candles_interval_symbol_time_idx ON candles(interval, symbol, timestamp);
      INSERT INTO candles
        (symbol, timestamp, close_timestamp, interval, open, high, low, close, volume, estimated_notional_volume)
      VALUES ('LEGACY', 0, 899999, '15m', 1, 1, 1, 1, 1, 1);
      INSERT INTO paper_accounts
        (id, name, status, initial_capital, cash, config_json, created_at, updated_at)
      VALUES ('account', 'legacy', 'active', 100000, 100000, '{"lookbackBars":100,"maxHoldBars":16}', 0, 0);
      INSERT INTO paper_positions
        (id, account_id, pair_key, leader, follower, lag_bars, side,
         leader_direction, follower_direction, leader_size, follower_size,
         leader_entry_px, follower_entry_px, leader_notional, follower_notional,
         notional, margin, entry_fee, entry_slippage, funding_settled_through,
         take_profit_pct, stop_loss_pct, max_hold_bars, entry_bar_timestamp,
         opened_at, updated_at)
      VALUES
        ('position', 'account', 'A->B', 'A', 'B', 2, 'long_follower',
         -1, 1, 1, 1, 100, 100, 100, 100, 200, 200, 0, 0, 0,
         0.1, 0.1, 16, 0, 0, 0);
      INSERT INTO research_runs
        (id, created_at, status, progress, stage, config_json, result_json)
      VALUES ('running-research', 0, 'running', 0.5, 'worker', '{}', '');
      UPDATE schema_meta SET value = '12' WHERE key = 'schema_version';
      UPDATE schema_meta SET value = '15m' WHERE key = 'candle_interval';
      COMMIT;
    `);
    legacy.close();

    const database = new DatabaseClient(path);
    try {
      assert.equal(database.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value, '13');
      assert.equal(database.db.prepare("SELECT value FROM schema_meta WHERE key = 'candle_interval'").get()?.value, '5m');
      const intervalColumn = (database.db.prepare('PRAGMA table_info(candles)').all() as Array<{ name: string; dflt_value: string | null }>).find((column) => column.name === 'interval');
      assert.equal(intervalColumn?.dflt_value, "'5m'");
      assert.equal(database.db.prepare("SELECT interval FROM candles WHERE symbol = 'LEGACY'").get()?.interval, '15m');
      const account = database.db.prepare("SELECT config_json FROM paper_accounts WHERE id = 'account'").get() as { config_json: string };
      assert.deepEqual(JSON.parse(account.config_json), { lookbackBars: 300, maxHoldBars: 48 });
      assert.deepEqual({ ...database.db.prepare("SELECT lag_bars, max_hold_bars FROM paper_positions WHERE id = 'position'").get() }, { lag_bars: 6, max_hold_bars: 48 });
      assert.equal(database.db.prepare("SELECT status FROM research_runs WHERE id = 'running-research'").get()?.status, 'failed');
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
