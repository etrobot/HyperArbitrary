/**
 * 参数寻优任务持久化（§10.6）：run 级配置/结果 + trial 明细 + 逐轴敏感度。
 * 每个 trial 都可按 params_json 单独重放；失败 trial 必须记录错误，不能静默丢弃。
 */
import { randomUUID } from 'node:crypto';
import type {
  CostScenarioMetric,
  JointFoldMetric,
  OptimizationResult,
  OptimizationSensitivity,
  OptimizationTrial,
  ResearchCandidateResult,
  ResearchConfig,
} from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';

export type OptimizationStatus = 'running' | 'completed' | 'failed' | 'cancelled';

interface RunRow {
  id: string;
  created_at: number;
  status: string;
  progress: number;
  strategy_version: string | null;
  dataset_version: string | null;
  data_cutoff: number | null;
  cache_key: string | null;
  stage: string | null;
  config_json: string | null;
  result_json: string | null;
  error: string | null;
  completed_at: number | null;
}

export class OptimizationRunRepository {
  constructor(private readonly database: DatabaseClient) {}

  create(config: unknown, meta?: { cacheKey?: string; strategyVersion?: string; datasetVersion?: string | null; dataCutoff?: number | null }): string {
    const id = randomUUID();
    this.database.db.prepare(`
      INSERT INTO optimization_runs (id, created_at, status, progress, strategy_version, dataset_version, data_cutoff, cache_key, config_json)
      VALUES (?, ?, 'running', 0, ?, ?, ?, ?, ?)
    `).run(id, Date.now(), meta?.strategyVersion ?? null, meta?.datasetVersion ?? null, meta?.dataCutoff ?? null, meta?.cacheKey ?? null, JSON.stringify(config));
    return id;
  }

  updateStatus(id: string, patch: { status?: OptimizationStatus; progress?: number; result?: OptimizationResult | null; error?: string; stage?: string }): void {
    this.database.db.prepare(`
      UPDATE optimization_runs SET status = ?, progress = COALESCE(?, progress), result_json = ?, stage = ?, error = ?, completed_at = ?
      WHERE id = ? AND status = 'running'
    `).run(
      patch.status ?? 'running',
      patch.progress ?? null,
      patch.result !== undefined ? JSON.stringify(patch.result) : null,
      patch.stage ?? 'running',
      patch.error ?? null,
      patch.status === 'completed' || patch.status === 'failed' || patch.status === 'cancelled' ? Date.now() : null,
      id,
    );
  }

  updateProgress(id: string, progress: number): void {
    this.database.db.prepare("UPDATE optimization_runs SET progress = ? WHERE id = ? AND status = 'running'").run(progress, id);
  }

  updateStageForRunning(id: string, stage: string): void {
    this.database.db.prepare("UPDATE optimization_runs SET stage = ? WHERE id = ? AND status = 'running'").run(stage, id);
  }

  bindCacheMeta(id: string, meta: { cacheKey: string; datasetVersion?: string | null }): void {
    this.database.db.prepare(`
      UPDATE optimization_runs
      SET cache_key = ?, dataset_version = COALESCE(?, dataset_version)
      WHERE id = ? AND status = 'running'
    `).run(meta.cacheKey, meta.datasetVersion ?? null, id);
  }

  /** 服务重启后把遗留 running 标为 failed，避免永久孤儿任务。 */
  failOrphanRunning(reason: string): number {
    const result = this.database.db.prepare(`
      UPDATE optimization_runs
      SET status = 'failed', stage = 'failed', error = ?, completed_at = ?
      WHERE status = 'running'
    `).run(reason, Date.now());
    return Number(result.changes ?? 0);
  }

  listRunningIds(): string[] {
    const rows = this.database.db.prepare("SELECT id FROM optimization_runs WHERE status = 'running'").all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  getById(id: string): { id: string; createdAt: number; status: OptimizationStatus; progress: number; strategyVersion: string | null; datasetVersion: string | null; dataCutoff: number | null; cacheKey: string | null; stage: string | null; config: unknown; result: OptimizationResult | null; error: string | null } | null {
    const row = this.database.db.prepare('SELECT * FROM optimization_runs WHERE id = ?').get(id) as RunRow | undefined;
    if (!row) return null;
    let config: unknown = null;
    let result: OptimizationResult | null = null;
    try { if (row.config_json) config = JSON.parse(row.config_json); } catch { /* ignore */ }
    try { if (row.result_json) result = JSON.parse(row.result_json) as OptimizationResult; } catch { /* ignore */ }
    const status = (['running', 'completed', 'failed', 'cancelled'] as OptimizationStatus[]).includes(row.status as OptimizationStatus) ? row.status as OptimizationStatus : 'failed';
    return {
      id: row.id,
      createdAt: row.created_at,
      status,
      progress: row.progress,
      strategyVersion: row.strategy_version,
      datasetVersion: row.dataset_version,
      dataCutoff: row.data_cutoff,
      cacheKey: row.cache_key,
      stage: row.stage,
      config,
      result,
      error: row.error,
    };
  }

  findByCacheKey(cacheKey: string, strategyVersion?: string | null): OptimizationRunRepository['getById'] extends (x: string) => infer R ? (Exclude<R, null>) | null : never {
    const row = this.database.db.prepare(`
      SELECT * FROM optimization_runs
      WHERE cache_key = ? AND status = 'completed'
        AND (? IS NULL OR strategy_version = ?)
      ORDER BY created_at DESC LIMIT 1
    `).get(cacheKey, strategyVersion ?? null, strategyVersion ?? null) as RunRow | undefined;
    if (!row) return null;
    let config: unknown = null;
    let result: OptimizationResult | null = null;
    try { if (row.config_json) config = JSON.parse(row.config_json); } catch { /* ignore */ }
    try { if (row.result_json) result = JSON.parse(row.result_json) as OptimizationResult; } catch { /* ignore */ }
    const status = 'completed' as OptimizationStatus;
    return { id: row.id, createdAt: row.created_at, status, progress: row.progress, strategyVersion: row.strategy_version, datasetVersion: row.dataset_version, dataCutoff: row.data_cutoff, cacheKey: row.cache_key, stage: row.stage, config, result, error: row.error };
  }

  saveTrials(runId: string, trials: OptimizationTrial[]): void {
    const statement = this.database.db.prepare(`
      INSERT OR REPLACE INTO optimization_trials (run_id, idx, stage, params_json, in_sample_json, validation_json, duration_ms, cache_hit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.database.transaction(() => {
      for (const trial of trials) statement.run(runId, trial.index, trial.stage, JSON.stringify(trial.params), JSON.stringify(trial.inSample), JSON.stringify(trial.validation), trial.durationMs, trial.cacheHit ? 1 : 0);
    });
  }

  listTrials(runId: string): OptimizationTrial[] {
    const rows = this.database.db.prepare('SELECT * FROM optimization_trials WHERE run_id = ? ORDER BY idx ASC').all(runId) as Array<{ idx: number; stage: string; params_json: string; in_sample_json: string; validation_json: string; duration_ms: number; cache_hit: number }>;
    return rows.map((r) => ({
      index: r.idx,
      stage: r.stage as OptimizationTrial['stage'],
      params: JSON.parse(r.params_json) as Record<string, number>,
      inSample: JSON.parse(r.in_sample_json),
      validation: JSON.parse(r.validation_json),
      durationMs: r.duration_ms,
      cacheHit: r.cache_hit === 1,
    }));
  }

  saveSensitivity(runId: string, sensitivity: OptimizationSensitivity): void {
    const statement = this.database.db.prepare(`
      INSERT OR REPLACE INTO optimization_sensitivity (run_id, axis_key, values_json, metrics_json, is_sensitive, is_plateau, recommended_min, recommended_max)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.database.transaction(() => {
      for (const axis of sensitivity.axes) {
        statement.run(runId, axis.key, JSON.stringify(axis.values), JSON.stringify(axis.metrics), axis.isSensitive ? 1 : 0, axis.isPlateau ? 1 : 0, axis.recommendedMin, axis.recommendedMax);
      }
    });
  }
  /** 读取 run 的原始 result_json（不绑定具体类型），供联合模式与 API 使用。 */
  getResultJson(runId: string): unknown {
    const row = this.database.db.prepare('SELECT result_json FROM optimization_runs WHERE id = ?').get(runId) as { result_json: string | null } | undefined;
    if (!row?.result_json) return null;
    try { return JSON.parse(row.result_json); } catch { return null; }
  }

  saveResearchCandidates(runId: string, candidates: Array<{ index: number; researchConfig: ResearchConfig; status: string; eliminationReason?: string; cheapScore: number | null; robustScore: number | null; selectedPairCount: number; pairStability: number | null; foldCount: number; durationMs: number; cacheHit?: boolean }>): void {
    const statement = this.database.db.prepare(`
      INSERT OR REPLACE INTO optimization_research_candidates
        (run_id, candidate_index, status, research_config_json, robust_score, cheap_score, elimination_reason, selected_pair_count, pair_stability, fold_count, duration_ms, cache_hit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.database.transaction(() => {
      for (const c of candidates) {
        statement.run(runId, c.index, c.status, JSON.stringify(c.researchConfig), c.robustScore, c.cheapScore, c.eliminationReason ?? null, c.selectedPairCount, c.pairStability, c.foldCount, c.durationMs, c.cacheHit ? 1 : 0);
      }
    });
  }

  saveJointFolds(runId: string, candidateIndex: number, trialIndex: number, folds: JointFoldMetric[]): void {
    const statement = this.database.db.prepare(`
      INSERT OR REPLACE INTO optimization_fold_results
        (run_id, candidate_index, trial_index, fold_index, research_cutoff, validation_start, validation_end, objective, total_return_pct, sharpe, max_drawdown_pct, trade_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.database.transaction(() => {
      for (const f of folds) {
        statement.run(runId, candidateIndex, trialIndex, f.foldIndex, f.researchCutoff, f.validationStart, f.validationEnd, f.objective, f.totalReturnPct, f.sharpe, f.maxDrawdownPct, f.tradeCount);
      }
    });
  }

  saveJointCostScenarios(runId: string, candidateIndex: number, scenarios: Array<{ slippageBps: number; totalReturnPct: number; sharpe: number | null; maxDrawdownPct: number; tradeCount: number; costShareOfGrossPnl: number | null }>): void {
    const statement = this.database.db.prepare(`
      INSERT OR REPLACE INTO optimization_cost_scenarios
        (run_id, candidate_index, slippage_bps, total_return_pct, sharpe, max_drawdown_pct, trade_count, cost_share_of_gross_pnl)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.database.transaction(() => {
      for (const s of scenarios) statement.run(runId, candidateIndex, s.slippageBps, s.totalReturnPct, s.sharpe, s.maxDrawdownPct, s.tradeCount, s.costShareOfGrossPnl);
    });
  }

  listResearchCandidates(runId: string): Array<{ index: number; researchConfig: ResearchConfig; status: string; eliminationReason: string | null; cheapScore: number | null; robustScore: number | null; selectedPairCount: number | null; pairStability: number | null; foldCount: number | null; durationMs: number; cacheHit: boolean }> {
    const rows = this.database.db.prepare('SELECT * FROM optimization_research_candidates WHERE run_id = ? ORDER BY candidate_index ASC').all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      index: r.candidate_index as number,
      researchConfig: JSON.parse(r.research_config_json as string) as ResearchConfig,
      status: r.status as string,
      eliminationReason: r.elimination_reason as string | null,
      cheapScore: r.cheap_score as number | null,
      robustScore: r.robust_score as number | null,
      selectedPairCount: r.selected_pair_count as number | null,
      pairStability: r.pair_stability as number | null,
      foldCount: r.fold_count as number | null,
      durationMs: r.duration_ms as number,
      cacheHit: (r.cache_hit as number) === 1,
    }));
  }

  listJointFolds(runId: string): Array<{ candidateIndex: number; trialIndex: number; foldIndex: number; researchCutoff: number; validationStart: number; validationEnd: number; objective: number; totalReturnPct: number; sharpe: number | null; maxDrawdownPct: number; tradeCount: number }> {
    const rows = this.database.db.prepare('SELECT * FROM optimization_fold_results WHERE run_id = ? ORDER BY candidate_index ASC, trial_index ASC, fold_index ASC').all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      candidateIndex: r.candidate_index as number,
      trialIndex: r.trial_index as number,
      foldIndex: r.fold_index as number,
      researchCutoff: r.research_cutoff as number,
      validationStart: r.validation_start as number,
      validationEnd: r.validation_end as number,
      objective: r.objective as number,
      totalReturnPct: r.total_return_pct as number,
      sharpe: r.sharpe as number | null,
      maxDrawdownPct: r.max_drawdown_pct as number,
      tradeCount: r.trade_count as number,
    }));
  }

  listJointCostScenarios(runId: string): Array<{ candidateIndex: number; slippageBps: number; totalReturnPct: number; sharpe: number | null; maxDrawdownPct: number; tradeCount: number; costShareOfGrossPnl: number | null }> {
    const rows = this.database.db.prepare('SELECT * FROM optimization_cost_scenarios WHERE run_id = ? ORDER BY candidate_index ASC, slippage_bps ASC').all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      candidateIndex: r.candidate_index as number,
      slippageBps: r.slippage_bps as number,
      totalReturnPct: r.total_return_pct as number,
      sharpe: r.sharpe as number | null,
      maxDrawdownPct: r.max_drawdown_pct as number,
      tradeCount: r.trade_count as number,
      costShareOfGrossPnl: r.cost_share_of_gross_pnl as number | null,
    }));
  }

}