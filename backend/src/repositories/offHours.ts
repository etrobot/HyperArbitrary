import { randomUUID } from 'node:crypto';

import type {
  OffHoursResult,
  OffHoursRunRequest,
  OffHoursRunStatus,
  OffHoursRunView,
  OffHoursStage,
} from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';

interface RunRow {
  id: string;
  created_at: number;
  updated_at: number;
  status: string;
  stage: string;
  progress: number;
  request_json: string;
  result_json: string | null;
  warnings_json: string;
  error: string | null;
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function toView(row: RunRow): OffHoursRunView {
  return {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: row.status as OffHoursRunStatus,
    stage: row.stage as OffHoursStage,
    progress: row.progress,
    request: parseJson<OffHoursRunRequest>(row.request_json, {}),
    result: parseJson<OffHoursResult | null>(row.result_json, null),
    warnings: parseJson<string[]>(row.warnings_json, []),
    error: row.error,
  };
}

export class OffHoursRunRepository {
  constructor(private readonly database: DatabaseClient) {}

  create(request: OffHoursRunRequest, now = Date.now()): string {
    const id = randomUUID();
    this.database.db.prepare(`
      INSERT INTO offhours_runs (id, created_at, updated_at, status, stage, progress, request_json)
      VALUES (?, ?, ?, 'queued', 'queued', 0, ?)
    `).run(id, now, now, JSON.stringify(request));
    return id;
  }

  update(id: string, patch: {
    status?: OffHoursRunStatus;
    stage?: OffHoursStage;
    progress?: number;
    result?: OffHoursResult | null;
    warnings?: string[];
    error?: string | null;
    strategyVersion?: string | null;
    datasetVersion?: string | null;
  }): void {
    const assignments: string[] = ['updated_at = ?'];
    const values: Array<string | number | null> = [Date.now()];
    if (patch.status !== undefined) { assignments.push('status = ?'); values.push(patch.status); }
    if (patch.stage !== undefined) { assignments.push('stage = ?'); values.push(patch.stage); }
    if (patch.progress !== undefined) { assignments.push('progress = ?'); values.push(patch.progress); }
    if (patch.result !== undefined) { assignments.push('result_json = ?'); values.push(patch.result === null ? null : JSON.stringify(patch.result)); }
    if (patch.warnings !== undefined) { assignments.push('warnings_json = ?'); values.push(JSON.stringify(patch.warnings)); }
    if (patch.error !== undefined) { assignments.push('error = ?'); values.push(patch.error); }
    if (patch.strategyVersion !== undefined) { assignments.push('strategy_version = ?'); values.push(patch.strategyVersion); }
    if (patch.datasetVersion !== undefined) { assignments.push('dataset_version = ?'); values.push(patch.datasetVersion); }
    values.push(id);
    this.database.db.prepare(`UPDATE offhours_runs SET ${assignments.join(', ')} WHERE id = ?`).run(...values);
  }

  get(id: string): OffHoursRunView | null {
    const row = this.database.db.prepare('SELECT * FROM offhours_runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? toView(row) : null;
  }

  /** 最近一次成功完成、且结果完整的任务；运行中或失败的任务不覆盖可恢复结果。 */
  latestCompleted(strategyVersion?: string): OffHoursRunView | null {
    const row = this.database.db.prepare(`
      SELECT * FROM offhours_runs
      WHERE status = 'completed' AND result_json IS NOT NULL
        ${strategyVersion ? 'AND strategy_version = ?' : ''}
      ORDER BY created_at DESC LIMIT 1
    `).get(...(strategyVersion ? [strategyVersion] : [])) as RunRow | undefined;
    return row ? toView(row) : null;
  }

  /** 进程重启后遗留的 queued/running 任务不会自动继续，标记失败以免前端一直轮询。 */
  failStaleRunning(): number {
    const result = this.database.db.prepare(`
      UPDATE offhours_runs SET status = 'failed', error = '服务重启，任务未完成', updated_at = ?
      WHERE status IN ('queued', 'running')
    `).run(Date.now());
    return Number(result.changes ?? 0);
  }
}
