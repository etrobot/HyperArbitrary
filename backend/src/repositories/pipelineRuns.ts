import { randomUUID } from 'node:crypto';
import type { DatabaseClient } from '../db/client.js';
import type {
  CandleReadiness,
  PipelineExcludedSymbol,
  PipelinePairBacktest,
  PipelineResult,
  PipelineRunRequest,
  PipelineRunView,
  PipelineStage,
  PipelineStatus,
} from '../../../shared/types.js';

interface PipelineRow {
  id: string;
  created_at: number;
  updated_at: number;
  status: string;
  stage: string;
  progress: number;
  snapshot_id: string;
  symbols_json: string;
  end_time: number;
  required_bars: number;
  readiness_json: string | null;
  excluded_json: string;
  backfill_run_id: string | null;
  research_run_id: string | null;
  pair_backtests_json: string;
  portfolio_backtest_run_id: string | null;
  result_json: string | null;
  warnings_json: string;
  request_json: string;
  error: string | null;
}

const statuses: PipelineStatus[] = ['queued', 'running', 'completed', 'completed_empty', 'partial_failed', 'failed', 'cancelled'];
const stages: PipelineStage[] = ['snapshot', 'readiness', 'backfill', 'verify', 'research', 'pair_backtests', 'portfolio_backtest', 'ranking', 'completed'];

function json<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch (error) {
    return fallback;
  }
}

function view(row: PipelineRow): PipelineRunView {
  return {
    id: row.id,
    status: statuses.includes(row.status as PipelineStatus) ? row.status as PipelineStatus : 'failed',
    stage: stages.includes(row.stage as PipelineStage) ? row.stage as PipelineStage : 'completed',
    progress: row.progress,
    snapshotId: row.snapshot_id,
    symbols: json<string[]>(row.symbols_json, []),
    endTime: row.end_time,
    requiredBars: row.required_bars,
    readiness: json<CandleReadiness | null>(row.readiness_json, null),
    excludedSymbols: json<PipelineExcludedSymbol[]>(row.excluded_json, []),
    researchRunId: row.research_run_id,
    pairBacktests: json<PipelinePairBacktest[]>(row.pair_backtests_json, []),
    portfolioBacktestRunId: row.portfolio_backtest_run_id,
    result: json<PipelineResult | null>(row.result_json, null),
    error: row.error,
    request: json<PipelineRunRequest>(row.request_json, {}),
    backfillRunId: row.backfill_run_id,
    warnings: json<string[]>(row.warnings_json, []),
  };
}

export interface PipelineRunPatch {
  status?: PipelineStatus;
  stage?: PipelineStage;
  progress?: number;
  snapshotId?: string;
  symbols?: string[];
  endTime?: number;
  requiredBars?: number;
  readiness?: CandleReadiness | null;
  excludedSymbols?: PipelineExcludedSymbol[];
  backfillRunId?: string | null;
  researchRunId?: string | null;
  pairBacktests?: PipelinePairBacktest[];
  portfolioBacktestRunId?: string | null;
  result?: PipelineResult | null;
  warnings?: string[];
  error?: string | null;
}

export class PipelineRunRepository {
  constructor(private readonly database: DatabaseClient) {}

  create(request: PipelineRunRequest, endTime: number): string {
    const id = randomUUID();
    const now = Date.now();
    this.database.db.prepare(`
      INSERT INTO pipeline_runs
        (id, created_at, updated_at, status, stage, progress, snapshot_id, symbols_json,
         end_time, request_json)
      VALUES (?, ?, ?, 'queued', 'snapshot', 0, ?, ?, ?, ?)
    `).run(id, now, now, request.snapshotId ?? '', JSON.stringify(request.symbols ?? []), endTime, JSON.stringify(request));
    return id;
  }

  get(id: string): PipelineRunView | null {
    const row = this.database.db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(id) as PipelineRow | undefined;
    return row ? view(row) : null;
  }

  latest(): PipelineRunView | null {
    const row = this.database.db
      .prepare('SELECT * FROM pipeline_runs ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT 1')
      .get() as PipelineRow | undefined;
    return row ? view(row) : null;
  }

  listActive(): PipelineRunView[] {
    const rows = this.database.db.prepare("SELECT * FROM pipeline_runs WHERE status IN ('queued', 'running') ORDER BY created_at ASC").all() as unknown as PipelineRow[];
    return rows.map(view);
  }

  update(id: string, patch: PipelineRunPatch): void {
    const current = this.get(id);
    if (!current) return;
    const next = {
      status: patch.status ?? current.status,
      stage: patch.stage ?? current.stage,
      progress: patch.progress ?? current.progress,
      snapshotId: patch.snapshotId ?? current.snapshotId,
      symbols: patch.symbols ?? current.symbols,
      endTime: patch.endTime ?? current.endTime,
      requiredBars: patch.requiredBars ?? current.requiredBars,
      readiness: patch.readiness !== undefined ? patch.readiness : current.readiness,
      excludedSymbols: patch.excludedSymbols ?? current.excludedSymbols,
      backfillRunId: patch.backfillRunId !== undefined ? patch.backfillRunId : current.backfillRunId ?? null,
      researchRunId: patch.researchRunId !== undefined ? patch.researchRunId : current.researchRunId,
      pairBacktests: patch.pairBacktests ?? current.pairBacktests,
      portfolioBacktestRunId: patch.portfolioBacktestRunId !== undefined ? patch.portfolioBacktestRunId : current.portfolioBacktestRunId,
      result: patch.result !== undefined ? patch.result : current.result,
      warnings: patch.warnings ?? current.warnings ?? [],
      error: patch.error !== undefined ? patch.error : current.error,
    };
    this.database.db.prepare(`
      UPDATE pipeline_runs SET updated_at = ?, status = ?, stage = ?, progress = ?,
        snapshot_id = ?, symbols_json = ?, end_time = ?, required_bars = ?, readiness_json = ?,
        excluded_json = ?, backfill_run_id = ?, research_run_id = ?, pair_backtests_json = ?,
        portfolio_backtest_run_id = ?, result_json = ?, warnings_json = ?, error = ?
      WHERE id = ?
    `).run(
      Date.now(), next.status, next.stage, next.progress, next.snapshotId, JSON.stringify(next.symbols),
      next.endTime, next.requiredBars, next.readiness ? JSON.stringify(next.readiness) : null,
      JSON.stringify(next.excludedSymbols), next.backfillRunId, next.researchRunId,
      JSON.stringify(next.pairBacktests), next.portfolioBacktestRunId,
      next.result ? JSON.stringify(next.result) : null, JSON.stringify(next.warnings), next.error, id,
    );
  }
}
