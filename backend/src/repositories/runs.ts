/**
 * 研究 / 回测运行的任务语义持久化（§3.2 缺口 3 / §11）。
 *
 * 保存 status、progress、dataset/strategy version、cache_key 与失败信息，
 * 并支持按当前配置键命中持久化结果。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseClient } from '../db/client.js';

export type RunStatus = 'running' | 'completed' | 'failed' | 'partial_failed' | 'cancelled';

export interface RunTask {
  id: string;
  createdAt: number;
  status: RunStatus;
  progress: number;
  dataCutoff?: number | null;
  datasetVersion?: string | null;
  strategyVersion?: string | null;
  cacheKey?: string | null;
  stage?: string | null;
  error?: string | null;
  config?: unknown;
  result?: unknown;
}

interface TaskRow {
  id: string;
  created_at: number;
  status: string;
  progress: number;
  data_cutoff: number | null;
  dataset_version: string | null;
  strategy_version: string | null;
  cache_key: string | null;
  stage: string | null;
  error: string | null;
  config_json: string;
  result_json: string | null;
}

function toTask(row: TaskRow): RunTask {
  let config: unknown = null;
  let result: unknown = null;
  try { config = JSON.parse(row.config_json); } catch { config = null; }
  if (row.result_json) {
    try { result = JSON.parse(row.result_json); } catch { result = null; }
  }
  const status = (['running', 'completed', 'failed', 'partial_failed', 'cancelled'] as RunStatus[]).includes(row.status as RunStatus) ? row.status as RunStatus : 'failed';
  return {
    id: row.id,
    createdAt: row.created_at,
    status,
    progress: row.progress,
    dataCutoff: row.data_cutoff,
    datasetVersion: row.dataset_version,
    strategyVersion: row.strategy_version,
    cacheKey: row.cache_key,
    stage: row.stage,
    error: row.error,
    config,
    result,
  };
}

export class ResearchRunTaskRepository {
  constructor(
    private readonly database: DatabaseClient,
    private readonly table = 'research_runs',
  ) {}

  create(meta: { config: unknown; cacheKey?: string; strategyVersion?: string; datasetVersion?: string | null; dataCutoff?: number | null }): string {
    const id = randomUUID();
    this.database.db.prepare(`
      INSERT INTO research_runs (id, created_at, status, progress, cache_key, strategy_version, dataset_version, data_cutoff, config_json, result_json)
      VALUES (?, ?, 'running', 0, ?, ?, ?, ?, ?, '')
    `).run(id, Date.now(), meta.cacheKey ?? null, meta.strategyVersion ?? null, meta.datasetVersion ?? null, meta.dataCutoff ?? null, JSON.stringify(meta.config));
    return id;
  }

  updateStatus(id: string, patch: { status?: RunStatus; progress?: number; result?: unknown; error?: string; stage?: string }): void {
    const current = this.getById(id);
    if (!current) return;
    const status = patch.status ?? current.status;
    const progress = patch.progress ?? current.progress;
    this.database.db.prepare(`
      UPDATE research_runs SET status = ?, progress = ?, result_json = ?, stage = ?, error = ? WHERE id = ? AND status = 'running'
    `).run(status, progress, patch.result !== undefined ? JSON.stringify(patch.result) : current.result !== undefined ? JSON.stringify(current.result) : '', patch.stage ?? current.stage ?? 'running', patch.error ?? null, id);
  }

  getById(id: string): RunTask | null {
    const row = this.database.db.prepare('SELECT * FROM research_runs WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  /** 按配置键命中：同一配置 + 版本已完成的结果直接复用（用于研究 TTL 缓存与幂等）。 */
  findByCacheKey(cacheKey: string, status: RunStatus = 'completed', strategyVersion?: string | null): RunTask | null {
    const row = this.database.db.prepare(`
      SELECT * FROM research_runs
      WHERE cache_key = ? AND status = ?
        AND (? IS NULL OR strategy_version = ?)
      ORDER BY created_at DESC LIMIT 1
    `).get(cacheKey, status, strategyVersion ?? null, strategyVersion ?? null) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  /** 服务重启后恢复最近一次完整研究结果。运行中或损坏的空结果不会冒充历史结果。 */
  latestCompleted(strategyVersion?: string): RunTask | null {
    const query = this.database.db.prepare(`
      SELECT * FROM research_runs
      WHERE status = 'completed' AND result_json IS NOT NULL AND result_json <> ''
        AND (? IS NULL OR strategy_version = ?)
      ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?
    `);
    for (let offset = 0; ; offset += 1) {
      const row = query.get(strategyVersion ?? null, strategyVersion ?? null, offset) as TaskRow | undefined;
      if (!row) return null;
      const task = toTask(row);
      if (task.result !== null && task.result !== undefined
        && (!strategyVersion || (typeof task.result === 'object' && task.result !== null && (task.result as { strategyVersion?: unknown }).strategyVersion === strategyVersion))) return task;
    }
  }

  cancel(id: string): boolean {
    const result = this.database.db.prepare("UPDATE research_runs SET status = 'cancelled', stage = 'cancelled', error = 'cancelled by user' WHERE id = ? AND status = 'running'").run(id);
    return Number(result.changes) > 0;
  }
}

export class BacktestRunTaskRepository {
  constructor(private readonly database: DatabaseClient) {}

  create(meta: { config: unknown; cacheKey?: string; strategyVersion?: string; datasetVersion?: string | null; dataCutoff?: number | null }): string {
    const id = randomUUID();
    this.database.db.prepare(`
      INSERT INTO backtest_runs (id, created_at, status, progress, cache_key, strategy_version, dataset_version, data_cutoff, config_json, result_json)
      VALUES (?, ?, 'running', 0, ?, ?, ?, ?, ?, '')
    `).run(id, Date.now(), meta.cacheKey ?? null, meta.strategyVersion ?? null, meta.datasetVersion ?? null, meta.dataCutoff ?? null, JSON.stringify(meta.config));
    return id;
  }

  updateStatus(id: string, patch: { status?: RunStatus; progress?: number; result?: unknown; error?: string; stage?: string }): void {
    const current = this.getById(id);
    if (!current) return;
    const status = patch.status ?? current.status;
    const progress = patch.progress ?? current.progress;
    this.database.db.prepare(`
      UPDATE backtest_runs SET status = ?, progress = ?, result_json = ?, stage = ?, error = ? WHERE id = ? AND status = 'running'
    `).run(status, progress, patch.result !== undefined ? JSON.stringify(patch.result) : current.result !== undefined ? JSON.stringify(current.result) : '', patch.stage ?? current.stage ?? 'running', patch.error ?? null, id);
  }

  getById(id: string): RunTask | null {
    const row = this.database.db.prepare('SELECT * FROM backtest_runs WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  findByCacheKey(cacheKey: string, strategyVersion?: string | null): RunTask | null {
    const row = this.database.db.prepare(`
      SELECT * FROM backtest_runs
      WHERE cache_key = ? AND status = 'completed'
        AND (? IS NULL OR strategy_version = ?)
      ORDER BY created_at DESC LIMIT 1
    `).get(cacheKey, strategyVersion ?? null, strategyVersion ?? null) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  /** 服务重启后恢复最近一次完整回测结果。 */
  latestCompleted(strategyVersion?: string): RunTask | null {
    const query = this.database.db.prepare(`
      SELECT * FROM backtest_runs
      WHERE status = 'completed' AND result_json IS NOT NULL AND result_json <> ''
        AND (? IS NULL OR strategy_version = ?)
      ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?
    `);
    for (let offset = 0; ; offset += 1) {
      const row = query.get(strategyVersion ?? null, strategyVersion ?? null, offset) as TaskRow | undefined;
      if (!row) return null;
      const task = toTask(row);
      if (task.result !== null && task.result !== undefined
        && (!strategyVersion || (typeof task.result === 'object' && task.result !== null && (task.result as { strategyVersion?: unknown }).strategyVersion === strategyVersion))) return task;
    }
  }

  cancel(id: string): boolean {
    const result = this.database.db.prepare("UPDATE backtest_runs SET status = 'cancelled', stage = 'cancelled', error = 'cancelled by user' WHERE id = ? AND status = 'running'").run(id);
    return Number(result.changes) > 0;
  }
}
