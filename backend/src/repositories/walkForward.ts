import { randomUUID } from 'node:crypto';

import type {
  DailyMarketUniverseSnapshot,
  DailyPairSelectionSnapshot,
  CandleReadiness,
  PipelineExcludedSymbol,
  WalkForwardBacktestRequest,
  WalkForwardBacktestResult,
  WalkForwardRunView,
  WalkForwardStage,
  WalkForwardStatus,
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
  readiness_json: string | null;
  excluded_json: string;
  result_json: string | null;
  warnings_json: string;
  error: string | null;
}

interface UniverseRow {
  run_id: string;
  id: string;
  decision_time: number;
  effective_from: number;
  requested_source: string;
  actual_source: string | null;
  source: string;
  status: string;
  symbols_json: string;
  notional_json: string;
  captured_at: number | null;
  age_ms: number | null;
  coverage_ratio: number;
  universe_hash: string;
  fallback_reason: string | null;
  estimated: number;
  warnings_json: string;
  warning: string | null;
}

interface RankingRow {
  run_id: string;
  decision_time: number;
  effective_from: number;
  effective_until: number;
  selection_id: string;
  market_universe_id: string;
  research_run_id: string | null;
  status: string;
  requested_symbol_count: number | null;
  ready_symbol_count: number | null;
  excluded_symbol_count: number | null;
  rank: number;
  pair_key: string;
  pair_id: string;
  pair_json: string;
  data_cutoff: number | null;
  dataset_version: string | null;
  warnings_json: string;
}

function parse<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

const statuses: WalkForwardStatus[] = ['queued', 'running', 'completed', 'partial_failed', 'failed', 'cancelled'];
const stages: WalkForwardStage[] = ['planning', 'data_readiness', 'universe_build', 'daily_research', 'selection_schedule', 'portfolio_backtest', 'reporting', 'completed'];

export class WalkForwardRepository {
  constructor(private readonly database: DatabaseClient) {}

  create(request: WalkForwardBacktestRequest): string {
    const id = randomUUID();
    const now = Date.now();
    this.database.db.prepare(`
      INSERT INTO walk_forward_backtest_runs
        (id, created_at, updated_at, status, stage, progress, request_json)
      VALUES (?, ?, ?, 'queued', 'planning', 0, ?)
    `).run(id, now, now, JSON.stringify(request));
    this.addEvent(id, 'walk_forward_created', { requestedSource: request.marketUniverseMode, fallbackPolicy: request.fallbackPolicy, startTime: request.startTime, endTime: request.endTime });
    return id;
  }

  get(id: string): WalkForwardRunView | null {
    const row = this.database.db.prepare('SELECT * FROM walk_forward_backtest_runs WHERE id = ?').get(id) as RunRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      status: statuses.includes(row.status as WalkForwardStatus) ? row.status as WalkForwardStatus : 'failed',
      stage: stages.includes(row.stage as WalkForwardStage) ? row.stage as WalkForwardStage : 'reporting',
      progress: row.progress,
      request: parse<WalkForwardBacktestRequest>(row.request_json, { startTime: 0, endTime: 0, decisionTimeUtcHour: 0, rebalanceEveryDays: 1, topPairsPerDay: 0, marketUniverseMode: 'daily_candle_notional', fallbackPolicy: 'strict' }),
      readiness: parse<CandleReadiness | null>(row.readiness_json, null),
      excludedSymbols: parse<PipelineExcludedSymbol[]>(row.excluded_json, []),
      result: parse<WalkForwardBacktestResult | null>(row.result_json, null),
      error: row.error,
      warnings: parse<string[]>(row.warnings_json, []),
    };
  }

  listActive(): WalkForwardRunView[] {
    const rows = this.database.db.prepare("SELECT * FROM walk_forward_backtest_runs WHERE status IN ('queued', 'running') ORDER BY created_at ASC").all() as unknown as RunRow[];
    return rows.map((row) => this.get(row.id)).filter((row): row is WalkForwardRunView => row !== null);
  }

  latestActive(): WalkForwardRunView | null {
    const row = this.database.db.prepare("SELECT id FROM walk_forward_backtest_runs WHERE status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1").get() as { id?: string } | undefined;
    return row?.id ? this.get(row.id) : null;
  }

  /** 最近一次任务（含已完成结果），用于服务重启后恢复 UI。 */
  latest(): WalkForwardRunView | null {
    const row = this.database.db.prepare('SELECT id FROM walk_forward_backtest_runs ORDER BY created_at DESC LIMIT 1').get() as { id?: string } | undefined;
    return row?.id ? this.get(row.id) : null;
  }

  update(id: string, patch: {
    status?: WalkForwardStatus;
    stage?: WalkForwardStage;
    progress?: number;
    readiness?: CandleReadiness | null;
    excludedSymbols?: PipelineExcludedSymbol[];
    result?: WalkForwardBacktestResult | null;
    warnings?: string[];
    error?: string | null;
  }): void {
    const current = this.get(id);
    if (!current) return;
    this.database.db.prepare(`
      UPDATE walk_forward_backtest_runs
      SET updated_at = ?, status = ?, stage = ?, progress = ?, readiness_json = ?, excluded_json = ?, result_json = ?, warnings_json = ?, error = ?
      WHERE id = ? AND status IN ('queued', 'running')
    `).run(
      Date.now(), patch.status ?? current.status, patch.stage ?? current.stage,
      patch.progress ?? current.progress,
      patch.readiness !== undefined ? (patch.readiness ? JSON.stringify(patch.readiness) : null) : current.readiness ? JSON.stringify(current.readiness) : null,
      JSON.stringify(patch.excludedSymbols ?? current.excludedSymbols),
      patch.result !== undefined ? (patch.result ? JSON.stringify(patch.result) : null) : current.result ? JSON.stringify(current.result) : null,
      JSON.stringify(patch.warnings ?? current.warnings), patch.error !== undefined ? patch.error : current.error, id,
    );
  }

  updateVersions(id: string, versions: { datasetVersion?: string | null; researchStrategyVersion: string; backtestStrategyVersion: string; featureEngineVersion: string; trendConfigVersion: string }): void {
    this.database.db.prepare(`
      UPDATE walk_forward_backtest_runs
      SET updated_at = ?, dataset_version = ?, research_strategy_version = ?,
          backtest_strategy_version = ?, feature_engine_version = ?, trend_config_version = ?
      WHERE id = ?
    `).run(Date.now(), versions.datasetVersion ?? null, versions.researchStrategyVersion, versions.backtestStrategyVersion, versions.featureEngineVersion, versions.trendConfigVersion, id);
  }

  cancel(id: string): boolean {
    const result = this.database.db.prepare(`
      UPDATE walk_forward_backtest_runs
      SET updated_at = ?, status = 'cancelled', stage = 'completed', error = 'cancelled by user'
      WHERE id = ? AND status IN ('queued', 'running')
    `).run(Date.now(), id);
    if (Number(result.changes) > 0) {
      this.addEvent(id, 'walk_forward_cancelled');
      return true;
    }
    return false;
  }

  saveUniverse(runId: string, universe: DailyMarketUniverseSnapshot): void {
    this.database.db.prepare(`
      INSERT INTO daily_market_universes
        (run_id, id, decision_time, effective_from, requested_source, actual_source, source, status, symbols_json,
         notional_json, captured_at, age_ms, coverage_ratio, universe_hash, fallback_reason, estimated, warnings_json, warning)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, decision_time) DO UPDATE SET
        id = excluded.id, effective_from = excluded.effective_from, requested_source = excluded.requested_source,
        actual_source = excluded.actual_source, source = excluded.source,
        status = excluded.status, symbols_json = excluded.symbols_json,
        notional_json = excluded.notional_json, captured_at = excluded.captured_at,
        age_ms = excluded.age_ms, coverage_ratio = excluded.coverage_ratio,
        universe_hash = excluded.universe_hash, fallback_reason = excluded.fallback_reason,
        estimated = excluded.estimated, warnings_json = excluded.warnings_json, warning = excluded.warning
    `).run(
      runId, universe.id, universe.decisionTime, universe.effectiveFrom, universe.requestedSource,
      universe.actualSource, universe.source,
      universe.status, JSON.stringify(universe.symbols), JSON.stringify(universe.estimatedNotionalBySymbol),
      universe.capturedAt, universe.ageMs, universe.coverageRatio, universe.hash, universe.fallbackReason,
      universe.estimated ? 1 : 0, JSON.stringify(universe.warnings), universe.warning ?? null,
    );
  }

  saveSelection(runId: string, selection: DailyPairSelectionSnapshot): void {
    const db = this.database.db;
    db.prepare('DELETE FROM daily_pair_rankings WHERE run_id = ? AND decision_time = ?').run(runId, selection.decisionTime);
    const insert = db.prepare(`
      INSERT INTO daily_pair_rankings
        (run_id, decision_time, effective_from, effective_until, selection_id,
         market_universe_id, research_run_id, status, requested_symbol_count,
         ready_symbol_count, excluded_symbol_count, rank, pair_key, pair_id,
         pair_json, data_cutoff, dataset_version, warnings_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    if (selection.pairs.length === 0) {
      insert.run(runId, selection.decisionTime, selection.effectiveFrom, selection.effectiveUntil,
        `${runId}:${selection.decisionTime}`, selection.marketUniverseId, selection.researchRunId,
        selection.status, selection.requestedSymbolCount ?? null, selection.readySymbolCount ?? null,
        selection.excludedSymbolCount ?? null, 0, '', '', 'null', selection.dataCutoff ?? null,
        selection.datasetVersion ?? null, JSON.stringify(selection.warnings));
      return;
    }
    for (const item of selection.pairs) {
      insert.run(runId, selection.decisionTime, item.effectiveFrom, item.effectiveUntil,
        item.selectionId, item.marketUniverseId, item.researchRunId, selection.status,
        selection.requestedSymbolCount ?? null, selection.readySymbolCount ?? null,
        selection.excludedSymbolCount ?? null, item.rank, item.pairKey, item.pairId, JSON.stringify(item.pair),
        selection.dataCutoff ?? null, selection.datasetVersion ?? null, JSON.stringify(selection.warnings));
    }
  }

  universes(runId: string): DailyMarketUniverseSnapshot[] {
    const rows = this.database.db.prepare('SELECT * FROM daily_market_universes WHERE run_id = ? ORDER BY decision_time ASC').all(runId) as unknown as UniverseRow[];
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      decisionTime: row.decision_time,
      effectiveFrom: row.effective_from,
      requestedSource: row.requested_source as DailyMarketUniverseSnapshot['requestedSource'],
      actualSource: row.actual_source as DailyMarketUniverseSnapshot['actualSource'],
      source: row.source as DailyMarketUniverseSnapshot['source'],
      symbols: parse<string[]>(row.symbols_json, []),
      estimatedNotionalBySymbol: parse<Record<string, number>>(row.notional_json, {}),
      capturedAt: row.captured_at,
      ageMs: row.age_ms,
      coverageRatio: row.coverage_ratio,
      hash: row.universe_hash,
      status: ['ready', 'degraded', 'unavailable', 'invalid'].includes(row.status) ? row.status as DailyMarketUniverseSnapshot['status'] : 'invalid',
      fallbackReason: row.fallback_reason,
      estimated: row.estimated === 1,
      warnings: parse<string[]>(row.warnings_json, row.warning ? [row.warning] : []),
      warning: row.warning ?? undefined,
    }));
  }

  selections(runId: string): DailyPairSelectionSnapshot[] {
    const rows = this.database.db.prepare('SELECT * FROM daily_pair_rankings WHERE run_id = ? ORDER BY decision_time ASC, rank ASC').all(runId) as unknown as RankingRow[];
    const grouped = new Map<number, DailyPairSelectionSnapshot>();
    for (const row of rows) {
      let snapshot = grouped.get(row.decision_time);
      if (!snapshot) {
        snapshot = {
          decisionTime: row.decision_time,
          effectiveFrom: row.effective_from,
          effectiveUntil: row.effective_until,
          marketUniverseId: row.market_universe_id,
          researchRunId: row.research_run_id,
          status: row.status as DailyPairSelectionSnapshot['status'],
          pairs: [],
          warnings: parse<string[]>(row.warnings_json, []),
          requestedSymbolCount: row.requested_symbol_count ?? undefined,
          readySymbolCount: row.ready_symbol_count ?? undefined,
          excludedSymbolCount: row.excluded_symbol_count ?? undefined,
          dataCutoff: row.data_cutoff,
          datasetVersion: row.dataset_version,
        };
        grouped.set(row.decision_time, snapshot);
      }
      if (row.rank <= 0 || row.pair_json === 'null') continue;
      const pair = parse<DailyPairSelectionSnapshot['pairs'][number]['pair'] | null>(row.pair_json, null);
      if (!pair) continue;
      snapshot.pairs.push({
        selectionId: row.selection_id,
        pairKey: row.pair_key,
        pairId: row.pair_id,
        decisionTime: row.decision_time,
        effectiveFrom: row.effective_from,
        effectiveUntil: row.effective_until,
        rank: row.rank,
        pair,
        researchRunId: row.research_run_id,
        marketUniverseId: row.market_universe_id,
      });
    }
    return [...grouped.values()];
  }

  addEvent(runId: string, event: string, payload: { decisionTime?: number; effectiveFrom?: number; selectionId?: string; pairKey?: string; [key: string]: unknown } = {}): void {
    const id = randomUUID();
    const { decisionTime, effectiveFrom, selectionId, pairKey, ...rest } = payload;
    this.database.db.prepare(`
      INSERT INTO walk_forward_backtest_events
        (id, run_id, created_at, event, decision_time, effective_from, selection_id, pair_key, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, runId, Date.now(), event, decisionTime ?? null, effectiveFrom ?? null, selectionId ?? null, pairKey ?? null, JSON.stringify(rest));
  }
}
