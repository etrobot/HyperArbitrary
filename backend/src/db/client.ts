import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { HYPERLIQUID_CANDLE_INTERVAL } from '../../../shared/constants.js';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';

/**
 * 支持就地升级的 schema 版本。绝大多数版本只新增表/列；v12 -> v13
 * 会保留旧周期 K 线并重建 candles 表默认值，同时迁移仍在使用的 Paper bar 计数。
 *
 * - 1 -> 2：历史 / 研究表
 * - 2 -> 3：模拟交易账本（paper_*）
 * - 7 -> 8：历史每日动态配对回测（walk_forward_*）
 * - 8 -> 9：每日市场池来源降级与审计字段
 * - 9 -> 10：动态回测实时行情门槛与排除标识
 * - 10 -> 11：15m candle 查询索引
 * - 11 -> 12：每日 selection 行情门槛计数
 * - 12 -> 13：主 candle 周期从 15m 切换为 5m
 */
const IN_PLACE_UPGRADES = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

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
    this.db.prepare(`
      INSERT INTO schema_meta (key, value) VALUES ('candle_interval', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(HYPERLIQUID_CANDLE_INTERVAL);
    // Run-task indexes reference columns added by the v3 -> v4 migration.
    // Create them only after schema migration so an old database can start.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS research_runs_latest_idx
        ON research_runs(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS backtest_runs_latest_idx
        ON backtest_runs(status, created_at DESC);
    `);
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
    if (current < 8) this.migrateTo8();
    if (current < 9) this.migrateTo9();
    if (current < 10) this.migrateTo10();
    if (current < 11) this.migrateTo11();
    if (current < 12) this.migrateTo12();
    if (current < 13) this.migrateTo13();

    let version = current;
    while (version < SCHEMA_VERSION && IN_PLACE_UPGRADES.has(version)) version += 1;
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

  /** v7 -> v8：SCHEMA_SQL 已负责建表，这个迁移保留明确的版本边界。 */
  private migrateTo8(): void {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS walk_forward_backtest_runs_status_idx
        ON walk_forward_backtest_runs(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS daily_market_universes_time_idx
        ON daily_market_universes(run_id, decision_time);
      CREATE INDEX IF NOT EXISTS daily_pair_rankings_lookup_idx
        ON daily_pair_rankings(run_id, decision_time, rank);
      CREATE INDEX IF NOT EXISTS walk_forward_events_lookup_idx
        ON walk_forward_backtest_events(run_id, created_at);
    `);
  }

  /** v8 -> v9：记录 requested/actual source，区分降级、估算和 invalid。 */
  private migrateTo9(): void {
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(daily_market_universes)').all() as Array<{ name: string }>)
        .map((column) => column.name),
    );
    const add = (name: string, definition: string): void => {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE daily_market_universes ADD COLUMN ${name} ${definition}`);
    };
    add('requested_source', "TEXT NOT NULL DEFAULT 'candle_notional_24h'");
    add('actual_source', 'TEXT');
    add('fallback_reason', 'TEXT');
    add('estimated', 'INTEGER NOT NULL DEFAULT 0');
    add('warnings_json', "TEXT NOT NULL DEFAULT '[]'");
  }

  /** v9 -> v10：动态回测在回补期间展示行情门槛与被排除的市场。 */
  private migrateTo10(): void {
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(walk_forward_backtest_runs)').all() as Array<{ name: string }>)
        .map((column) => column.name),
    );
    if (!columns.has('readiness_json')) this.db.exec('ALTER TABLE walk_forward_backtest_runs ADD COLUMN readiness_json TEXT');
    if (!columns.has('excluded_json')) this.db.exec("ALTER TABLE walk_forward_backtest_runs ADD COLUMN excluded_json TEXT NOT NULL DEFAULT '[]'");
  }

  /** v10 -> v11：所有 candle 查询显式按 interval 隔离，补复合索引。 */
  private migrateTo11(): void {
    this.db.exec('CREATE INDEX IF NOT EXISTS candles_interval_symbol_time_idx ON candles(interval, symbol, timestamp)');
  }

  /** v11 -> v12：selection 恢复时保留 requested/ready/excluded 审计计数。 */
  private migrateTo12(): void {
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(daily_pair_rankings)').all() as Array<{ name: string }>)
        .map((column) => column.name),
    );
    const add = (name: string): void => {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE daily_pair_rankings ADD COLUMN ${name} INTEGER`);
    };
    add('requested_symbol_count');
    add('ready_symbol_count');
    add('excluded_symbol_count');
  }

  /**
   * v12 -> v13：主 candle 周期从 15m 改为 5m。
   *
   * 旧 15m rows 必须原样保留，不能伪装成 5m；应用层后续只读取/写入 interval=5m。
   * Paper 账户和开放持仓中的 bar 计数乘以 3，以保持相同的真实时间跨度。
   */
  private migrateTo13(): void {
    this.transaction(() => {
      const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'candles'").get() as { sql?: string } | undefined;
      const hasFiveMinuteDefault = /\binterval\b[^,]*DEFAULT\s*['\"]5m['\"]/i.test(row?.sql ?? '');
      if (!hasFiveMinuteDefault) {
        this.db.exec(`
          DROP INDEX IF EXISTS candles_symbol_time_idx;
          DROP INDEX IF EXISTS candles_interval_symbol_time_idx;
          ALTER TABLE candles RENAME TO candles_interval_v12;
          CREATE TABLE candles (
            symbol TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            close_timestamp INTEGER NOT NULL,
            interval TEXT NOT NULL DEFAULT '5m',
            open REAL NOT NULL,
            high REAL NOT NULL,
            low REAL NOT NULL,
            close REAL NOT NULL,
            volume REAL NOT NULL,
            estimated_notional_volume REAL NOT NULL,
            source TEXT NOT NULL DEFAULT 'hyperliquid-candle',
            PRIMARY KEY (symbol, timestamp, interval)
          );
          INSERT INTO candles
            (symbol, timestamp, close_timestamp, interval, open, high, low, close,
             volume, estimated_notional_volume, source)
          SELECT symbol, timestamp, close_timestamp, interval, open, high, low, close,
                 volume, estimated_notional_volume, source
          FROM candles_interval_v12;
          DROP TABLE candles_interval_v12;
          CREATE INDEX candles_symbol_time_idx ON candles(symbol, timestamp);
          CREATE INDEX candles_interval_symbol_time_idx ON candles(interval, symbol, timestamp);
        `);
      }

      const accounts = this.db.prepare('SELECT id, config_json FROM paper_accounts').all() as Array<{ id: string; config_json: string }>;
      const updateAccount = this.db.prepare('UPDATE paper_accounts SET config_json = ? WHERE id = ?');
      for (const account of accounts) {
        try {
          const config = JSON.parse(account.config_json) as Record<string, unknown>;
          let changed = false;
          if (typeof config.lookbackBars === 'number' && Number.isFinite(config.lookbackBars) && config.lookbackBars > 0) {
            config.lookbackBars = Math.trunc(config.lookbackBars * 3);
            changed = true;
          }
          if (typeof config.maxHoldBars === 'number' && Number.isFinite(config.maxHoldBars) && config.maxHoldBars > 0) {
            config.maxHoldBars = Math.trunc(config.maxHoldBars * 3);
            changed = true;
          }
          if (changed) updateAccount.run(JSON.stringify(config), account.id);
        } catch {
          // 损坏的旧配置留给仓库默认值兜底，不让 interval 迁移阻止服务启动。
        }
      }
      this.db.exec(`
        UPDATE paper_positions
        SET lag_bars = lag_bars * 3, max_hold_bars = max_hold_bars * 3;

        UPDATE research_runs
        SET status = 'failed', stage = 'interval_migration', error = 'candle interval changed from 15m to 5m; rerun required'
        WHERE status = 'running';
        UPDATE backtest_runs
        SET status = 'failed', stage = 'interval_migration', error = 'candle interval changed from 15m to 5m; rerun required'
        WHERE status = 'running';
        UPDATE optimization_runs
        SET status = 'failed', stage = 'interval_migration', error = 'candle interval changed from 15m to 5m; rerun required'
        WHERE status = 'running';
        UPDATE pipeline_runs
        SET status = 'failed', stage = 'completed', error = 'candle interval changed from 15m to 5m; rerun required'
        WHERE status IN ('queued', 'running');
        UPDATE walk_forward_backtest_runs
        SET status = 'failed', stage = 'completed', error = 'candle interval changed from 15m to 5m; rerun required'
        WHERE status IN ('queued', 'running');
        UPDATE data_backfill_runs
        SET status = 'failed', error = 'candle interval changed from 15m to 5m; rerun required', completed_at = unixepoch('subsec') * 1000
        WHERE status = 'running';
      `);
    });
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
