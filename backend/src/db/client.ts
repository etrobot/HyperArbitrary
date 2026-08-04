import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';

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
    this.assertSchemaVersion();
  }

  private assertSchemaVersion(): void {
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
    if (current !== SCHEMA_VERSION) {
      throw new Error(
        `数据库结构版本为 ${current}，当前代码需要 ${SCHEMA_VERSION}。` +
          `请执行迁移或删除 ${this.path} 后重新采集。`,
      );
    }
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
