import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';

/**
 * 只新增表、不改动已有表的版本跳变。这些版本可以就地升级：新表由上面的
 * `CREATE TABLE IF NOT EXISTS` 建好，升级只需推进版本号，本地已回补的
 * K 线、funding 和快照都不受影响。
 *
 * - 1 -> 2：历史 / 研究表
 * - 2 -> 3：模拟交易账本（paper_*）
 */
const ADDITIVE_UPGRADES = new Set([1, 2, 3, 4, 5, 6]);

export class DatabaseClient {
  readonly db: DatabaseSync;

  constructor(readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // PRAGMA 必须逐条执行并早于建表：API、调度器、回补脚本和寻优 worker
    // 会同时打开这个库，WAL + busy_timeout 才能避免直接抛 SQLITE_BUSY。
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 8000');
    this.db.exec(SCHEMA_SQL);
    this.migrateSchema();
  }

  private migrateSchema(): void {
    const row = this.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value?: string } | undefined;
    const current = row?.value === undefined ? null : Number(row.value);

    if (current === null) {
      this.db
        .prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)")
        .run(String(SCHEMA_VERSION));
      return;
    }
    if (current === SCHEMA_VERSION) return;

    if (current < 4) this.migrateTo4();
    if (current < 6) this.migrateTo6();
    if (current < 7) this.migrateTo7();

    let version = current;
    while (version < SCHEMA_VERSION && ADDITIVE_UPGRADES.has(version)) version += 1;
    if (version !== SCHEMA_VERSION) {
      throw new Error(
        `数据库结构版本为 ${current}，当前代码需要 ${SCHEMA_VERSION}。` +
          `请执行迁移或删除 ${this.path} 后重新采集。`,
      );
    }
    this.db
      .prepare("UPDATE schema_meta SET value = ? WHERE key = 'schema_version'")
      .run(String(SCHEMA_VERSION));
  }

  /** v3 -> v4：为已存在的 research_runs / backtest_runs 补齐任务语义列。 */
  private migrateTo4(): void {
    const columns = (table: string): Set<string> =>
      new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    const add = (table: string, name: string, definition: string): void => {
      if (!columns(table).has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    };
    const cols: Array<[string, string, string]> = [
      ['research_runs', 'status', "TEXT NOT NULL DEFAULT 'completed'"],
      ['research_runs', 'progress', 'REAL NOT NULL DEFAULT 1'],
      ['research_runs', 'data_cutoff', 'INTEGER'],
      ['research_runs', 'dataset_version', 'TEXT'],
      ['research_runs', 'strategy_version', 'TEXT'],
      ['research_runs', 'cache_key', 'TEXT'],
      ['research_runs', 'error', 'TEXT'],
      ['backtest_runs', 'status', "TEXT NOT NULL DEFAULT 'completed'"],
      ['backtest_runs', 'progress', 'REAL NOT NULL DEFAULT 1'],
      ['backtest_runs', 'data_cutoff', 'INTEGER'],
      ['backtest_runs', 'dataset_version', 'TEXT'],
      ['backtest_runs', 'strategy_version', 'TEXT'],
      ['backtest_runs', 'cache_key', 'TEXT'],
      ['backtest_runs', 'error', 'TEXT'],
    ];
    for (const [table, name, def] of cols) add(table, name, def);
  }

  /** v5 -> v6：任务失败时保留可查询的执行阶段。 */
  private migrateTo6(): void {
    const columns = (table: string): Set<string> =>
      new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const table of ['research_runs', 'backtest_runs', 'optimization_runs']) {
      if (!columns(table).has('stage')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN stage TEXT NOT NULL DEFAULT 'queued'`);
    }
  }

  /** v6 -> v7：一键 pipeline 编排任务。 */
  private migrateTo7(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pipeline_runs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        stage TEXT NOT NULL DEFAULT 'snapshot',
        progress REAL NOT NULL DEFAULT 0,
        snapshot_id TEXT NOT NULL DEFAULT '',
        symbols_json TEXT NOT NULL DEFAULT '[]',
        end_time INTEGER NOT NULL,
        required_bars INTEGER NOT NULL DEFAULT 0,
        readiness_json TEXT,
        excluded_json TEXT NOT NULL DEFAULT '[]',
        backfill_run_id TEXT,
        research_run_id TEXT,
        pair_backtests_json TEXT NOT NULL DEFAULT '[]',
        portfolio_backtest_run_id TEXT,
        result_json TEXT,
        warnings_json TEXT NOT NULL DEFAULT '[]',
        request_json TEXT NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS pipeline_runs_status_idx ON pipeline_runs(status, updated_at DESC);
    `);
  }

  /** 写事务统一用 BEGIN IMMEDIATE，避免 WAL 下多写者升级锁时死锁 */
  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 回滚失败时保留原始错误
      }
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
