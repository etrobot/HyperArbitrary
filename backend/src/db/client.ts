import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { HYPERLIQUID_CANDLE_INTERVAL, HYPERLIQUID_DAILY_CANDLE_INTERVAL } from '../../../shared/constants.js';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';

/**
 * 开发阶段只接受当前 schema。历史结构不做原地兼容迁移，避免旧周期、旧缓存
 * 或旧字段被新逻辑继续读取；需要升级时应显式重建数据库或执行一次性数据整理。
 */
export class DatabaseClient {
  readonly db: DatabaseSync;

  constructor(readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 8000');

    this.assertCurrentSchema();
    this.db.exec(SCHEMA_SQL);
    this.db.prepare(`
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(String(SCHEMA_VERSION));
    this.db.prepare(`
      INSERT INTO schema_meta (key, value) VALUES ('candle_interval', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(HYPERLIQUID_CANDLE_INTERVAL);
    this.db.prepare(`
      INSERT INTO schema_meta (key, value) VALUES ('daily_candle_interval', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(HYPERLIQUID_DAILY_CANDLE_INTERVAL);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS research_runs_latest_idx
        ON research_runs(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS backtest_runs_latest_idx
        ON backtest_runs(status, created_at DESC);
    `);
  }

  private assertCurrentSchema(): void {
    const tables = this.db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    `).all() as Array<{ name: string }>;
    if (!tables.length) return;
    if (!tables.some((table) => table.name === 'schema_meta')) {
      this.db.close();
      throw new Error(`数据库 ${this.path} 没有 schema_version；开发版本不提供旧结构兼容，请重建数据库`);
    }
    const row = this.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value?: string } | undefined;
    const current = row?.value === undefined ? Number.NaN : Number(row.value);
    if (current === SCHEMA_VERSION) {
      // 结构校验（含 candle 周期元数据与表结构），防止把人工构造的旧结构库误当成当前库。
      this.assertCandleStructure(tables);
      return;
    }
    // 轻量原地迁移：本轮只新增表（CREATE TABLE IF NOT EXISTS），不修改既有表结构。
    // 旧版本的行情与历史任务完整保留；迁移前仍校验 candle 结构，迁移后写入最新 schema_version。
    if (Number.isFinite(current) && current < SCHEMA_VERSION && current >= 15) {
      this.assertCandleStructure(tables);
      this.db.exec(SCHEMA_SQL);
      this.db.prepare(`
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(SCHEMA_VERSION));
      this.db.prepare(`
        INSERT INTO schema_meta (key, value) VALUES ('schema_migrated_from', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(current));
      this.assertCandleStructure(tables);
      return;
    }
    this.db.close();
    throw new Error(
      `数据库结构版本为 ${Number.isFinite(current) ? current : 'unknown'}，当前代码需要 ${SCHEMA_VERSION}；`+
      '开发版本不提供向后兼容迁移，请显式整理或重建数据库',
    );
  }

  private assertCandleStructure(tables: Array<{ name: string }>): void {
    const metadata = new Map(
      (this.db.prepare('SELECT key, value FROM schema_meta').all() as Array<{ key: string; value: string }>)
        .map((item) => [item.key, item.value]),
    );
    const candleInterval = metadata.get('candle_interval');
    const dailyCandleInterval = metadata.get('daily_candle_interval');
    if (candleInterval !== HYPERLIQUID_CANDLE_INTERVAL
      || dailyCandleInterval !== HYPERLIQUID_DAILY_CANDLE_INTERVAL) {
      this.db.close();
      throw new Error(`数据库 ${this.path} 缺少当前 candle 周期元数据（5m/1d）或元数据不匹配；开发版本不混用旧行情，请重建数据库`);
    }
    const assertCandleTable = (tableName: 'candles' | 'daily_candles'): void => {
      if (!tables.some((table) => table.name === tableName)) {
        this.db.close();
        throw new Error(`数据库 ${this.path} 缺少当前 ${tableName} 表；开发版本不补建旧结构，请重建数据库`);
      }
      const columns = new Set(
        (this.db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map((column) => column.name),
      );
      const required = ['symbol', 'timestamp', 'close_timestamp', 'open', 'high', 'low', 'close', 'volume', 'estimated_notional_volume', 'source'];
      if (columns.has('interval') || required.some((column) => !columns.has(column))) {
        this.db.close();
        throw new Error(`数据库 ${this.path} 的 ${tableName} 仍是旧周期/旧字段结构；开发版本不做兼容，请重建数据库`);
      }
    };
    assertCandleTable('candles');
    assertCandleTable('daily_candles');
  }

  /** 写事务统一用 BEGIN IMMEDIATE，避免 WAL 下多写者升级锁时死锁。 */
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
        // 回滚失败时保留原始错误。
      }
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
