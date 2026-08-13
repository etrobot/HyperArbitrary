import { randomUUID } from 'node:crypto';
import type { DatabaseClient } from '../db/client.js';
import type {
  OffHoursOptimizationRequest,
  OffHoursOptimizationResult,
  OffHoursOptimizationRunView,
  OffHoursOptimizationStage,
  OffHoursOptimizationStatus,
} from '../../../shared/types.js';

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

function parse<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function toView(row: RunRow): OffHoursOptimizationRunView {
  return {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: row.status as OffHoursOptimizationStatus,
    stage: row.stage as OffHoursOptimizationStage,
    progress: row.progress,
    request: parse<OffHoursOptimizationRequest>(row.request_json, {}),
    result: parse<OffHoursOptimizationResult | null>(row.result_json, null),
    warnings: parse<string[]>(row.warnings_json, []),
    error: row.error,
  };
}

export class OffHoursOptimizationRepository {
  constructor(private readonly database: DatabaseClient) {}

  create(request: OffHoursOptimizationRequest, now = Date.now()): string {
    const id = randomUUID();
    this.database.db.prepare(`
      INSERT INTO offhours_optimization_runs (id, created_at, updated_at, status, stage, progress, request_json)
      VALUES (?, ?, ?, 'queued', 'queued', 0, ?)
    `).run(id, now, now, JSON.stringify(request));
    return id;
  }

  update(id: string, patch: {
    status?: OffHoursOptimizationStatus;
    stage?: OffHoursOptimizationStage;
    progress?: number;
    result?: OffHoursOptimizationResult | null;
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
    this.database.db.prepare(`UPDATE offhours_optimization_runs SET ${assignments.join(', ')} WHERE id = ?`).run(...values);
  }

  get(id: string): OffHoursOptimizationRunView | null {
    const row = this.database.db.prepare('SELECT * FROM offhours_optimization_runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? toView(row) : null;
  }

  latestCompleted(strategyVersion?: string): OffHoursOptimizationRunView | null {
    const row = this.database.db.prepare(`
      SELECT * FROM offhours_optimization_runs
      WHERE status = 'completed' AND result_json IS NOT NULL
        ${strategyVersion ? 'AND strategy_version = ?' : ''}
      ORDER BY created_at DESC LIMIT 1
    `).get(...(strategyVersion ? [strategyVersion] : [])) as RunRow | undefined;
    return row ? toView(row) : null;
  }

  failStaleRunning(): number {
    const result = this.database.db.prepare(`
      UPDATE offhours_optimization_runs
      SET status = 'failed', stage = 'failed', error = '服务重启，优化任务未完成', updated_at = ?
      WHERE status IN ('queued', 'running')
    `).run(Date.now());
    return Number(result.changes ?? 0);
  }
}
