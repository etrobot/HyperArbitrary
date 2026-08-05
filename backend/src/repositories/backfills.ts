/**
 * 数据回补异步任务的持久化（§11.1）。
 *
 * 回补不再阻塞 API：`POST /api/data/backfill/runs` 立即返回任务 id，
 * manager 在后台逐 symbol 增量补齐并更新 progress / 累计结果，前端轮询
 * `GET /api/data/backfill/runs/:id` 展示进度。
 */
import { randomUUID } from 'node:crypto';
import type { BackfillSummary } from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';

export type BackfillStatus = 'running' | 'completed' | 'failed' | 'partial_failed' | 'cancelled';

export interface BackfillRun {
  id: string;
  createdAt: number;
  status: BackfillStatus;
  progress: number;
  days: number;
  startTime: number;
  endTime: number;
  symbols: string[];
  result: BackfillSummary | null;
  error: string | null;
  completedAt: number | null;
}

interface RunRow {
  id: string;
  created_at: number;
  status: string;
  progress: number;
  days: number;
  start_time: number;
  end_time: number;
  symbols_json: string;
  results_json: string | null;
  error: string | null;
  cancelled: number;
  completed_at: number | null;
}

export class DataBackfillRepository {
  constructor(private readonly database: DatabaseClient) {}

  create(meta: { days: number; startTime: number; endTime: number; symbols: string[] }): string {
    const id = randomUUID();
    this.database.db.prepare(`
      INSERT INTO data_backfill_runs (id, created_at, status, progress, days, start_time, end_time, symbols_json)
      VALUES (?, ?, 'running', 0, ?, ?, ?, ?)
    `).run(id, Date.now(), meta.days, meta.startTime, meta.endTime, JSON.stringify(meta.symbols));
    return id;
  }

  get(id: string): BackfillRun | null {
    const row = this.database.db.prepare('SELECT * FROM data_backfill_runs WHERE id = ?').get(id) as RunRow | undefined;
    if (!row) return null;
    let symbols: string[] = [];
    let result: BackfillSummary | null = null;
    try { symbols = JSON.parse(row.symbols_json); } catch { /* ignore */ }
    try { if (row.results_json) result = JSON.parse(row.results_json) as BackfillSummary; } catch { /* ignore */ }
    const status = (['running', 'completed', 'failed', 'partial_failed', 'cancelled'] as BackfillStatus[]).includes(row.status as BackfillStatus)
      ? row.status as BackfillStatus : 'failed';
    return {
      id: row.id, createdAt: row.created_at, status, progress: row.progress, days: row.days,
      startTime: row.start_time, endTime: row.end_time, symbols, result, error: row.error, completedAt: row.completed_at,
    };
  }

  /** 幂等合并字段更新：只覆盖传入的字段。 */
  update(id: string, patch: { status?: BackfillStatus; progress?: number; result?: BackfillSummary | null; error?: string; cancelled?: boolean }): void {
    const current = this.get(id);
    if (!current) return;
    const cols: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.status !== undefined) { cols.push('status = ?'); values.push(patch.status); }
    if (patch.progress !== undefined) { cols.push('progress = ?'); values.push(patch.progress); }
    if (patch.result !== undefined) { cols.push('results_json = ?'); values.push(JSON.stringify(patch.result)); }
    if (patch.error !== undefined) { cols.push('error = ?'); values.push(patch.error); }
    if (patch.cancelled !== undefined) { cols.push('cancelled = ?'); values.push(patch.cancelled ? 1 : 0); }
    if (patch.status !== undefined && patch.status !== 'running') { cols.push('completed_at = ?'); values.push(Date.now()); }
    if (!cols.length) return;
    values.push(id);
    this.database.db.prepare(`UPDATE data_backfill_runs SET ${cols.join(', ')} WHERE id = ?`).run(...values);
  }
}
