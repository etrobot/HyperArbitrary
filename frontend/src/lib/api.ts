import type {
  BackfillRun,
  CandleBar,
  JointOptimizationResult,
  MarketRankingSnapshot,
  PaperAccountSnapshot,
  PaperEvaluationResult,
  PaperTrade,
  PaperTradingConfig,
  ResearchResult,
  PairResearchResult,
  PortfolioBacktestConfig,
  PortfolioBacktestResult,
  OffHoursConfig,
  OffHoursRunRequest,
  OffHoursRunView,
  OffHoursSymbolInfo,
  OffHoursOptimizationRequest,
  OffHoursOptimizationRunView,
  WalkForwardBacktestRequest,
  WalkForwardRunView,
  WalkForwardBacktestResult,
  PipelineRunRequest,
  PipelineRunView,
} from '../../../shared/types';
import { DEFAULT_BACKFILL_DAYS } from '../../../shared/constants';

const API = '/api';
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly payload: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { headers: { 'content-type': 'application/json' }, ...init });
  const payload = await response.json() as T & { detail?: string };
  if (!response.ok) throw new ApiError(payload.detail ?? `API ${response.status}`, response.status, payload);
  return payload;
}
export const fetchMarkets = () => request<MarketRankingSnapshot>('/markets');
export const fetchCandles = (symbol: string, hours = 72) => request<CandleBar[]>(`/data/candles?symbol=${encodeURIComponent(symbol)}&hours=${hours}`);
/** 指定历史区间的 5m K 线；休市偏离页要回看具体某一段，不能只按"最近 N 小时"取。 */
export const fetchCandleRange = (symbol: string, start: number, end: number) =>
  request<CandleBar[]>(`/data/candles?symbol=${encodeURIComponent(symbol)}&start=${start}&end=${end}`);
export const createBackfillRun = (days = DEFAULT_BACKFILL_DAYS, symbols?: string[]) => request<BackfillRun>('/data/backfill/runs', { method: 'POST', body: JSON.stringify({ days, symbols }) });
export const fetchBackfillRun = (id: string) => request<BackfillRun>(`/data/backfill/runs/${id}`);
export const cancelBackfillRun = (id: string) => request<{ id: string; status: string }>(`/data/backfill/runs/${id}/cancel`, { method: 'POST' });
interface TaskResponse<T> { id: string; cacheHit?: boolean; status?: string; result?: T }
export interface PersistedRun<T> {
  id: string;
  createdAt: number;
  status: string;
  progress: number;
  dataCutoff?: number | null;
  datasetVersion?: string | null;
  strategyVersion?: string | null;
  stage?: string | null;
  error?: string | null;
  config?: unknown;
  result?: T;
}
interface TaskState<T> extends PersistedRun<T> {}
function withCacheMetadata<T>(result: T, cacheHit: boolean): T {
  if (result && typeof result === 'object') return { ...(result as Record<string, unknown>), cacheHit } as T;
  return result;
}
async function waitForRun<T>(path: string, initial: TaskResponse<T>): Promise<T> {
  if (initial.result !== undefined) return withCacheMetadata(initial.result, initial.cacheHit === true);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const task = await request<TaskState<T>>(path);
    if (task.status === 'completed' && task.result !== undefined) return withCacheMetadata(task.result, false);
    if (task.status === 'failed' || task.status === 'cancelled') throw new Error(task.error ?? `任务 ${task.status}`);
  }
}
export const runResearch = async (symbols: string[], config?: Record<string, unknown>) => {
  const response = await request<TaskResponse<ResearchResult>>('/research/runs', { method: 'POST', body: JSON.stringify({ symbols, config, options: { folds: 3, trend: true } }) });
  return waitForRun(`/research/runs/${response.id}`, response);
};
export const fetchLatestResearchRun = () => request<PersistedRun<ResearchResult> | null>('/research/runs/latest');
export const runBacktest = async (pair: PairResearchResult, config: Partial<PortfolioBacktestConfig> = {}) => {
  const response = await request<TaskResponse<PortfolioBacktestResult>>('/backtest/runs', { method: 'POST', body: JSON.stringify({ pairs: [pair], config }) });
  return waitForRun(`/backtest/runs/${response.id}`, response);
};
export const fetchLatestBacktestRun = () => request<PersistedRun<PortfolioBacktestResult> | null>('/backtest/runs/latest');
export const createPipelineRun = (input: PipelineRunRequest) => request<{ id: string; status: string }>('/pipeline/runs', { method: 'POST', body: JSON.stringify(input) });
export const fetchPipelineRun = (id: string) => request<PipelineRunView>(`/pipeline/runs/${id}`);
export const fetchLatestPipelineRun = () => request<PipelineRunView | null>('/pipeline/runs/latest');
export const cancelPipelineRun = (id: string) => request<PipelineRunView>(`/pipeline/runs/${id}/cancel`, { method: 'POST' });

export const createWalkForwardRun = (input: WalkForwardBacktestRequest) => request<{ id: string; status: string }>('/walk-forward-backtest/runs', { method: 'POST', body: JSON.stringify(input) });
export const fetchWalkForwardRun = (id: string) => request<WalkForwardRunView>(`/walk-forward-backtest/runs/${id}`);
export const fetchLatestWalkForwardRun = () => request<WalkForwardRunView | null>('/walk-forward-backtest/runs/latest');
export const cancelWalkForwardRun = (id: string) => request<{ id: string; status: string }>(`/walk-forward-backtest/runs/${id}/cancel`, { method: 'POST' });
export const fetchWalkForwardSelections = (id: string) => request<WalkForwardBacktestResult['selections']>(`/walk-forward-backtest/runs/${id}/selections`);

export async function waitForWalkForward(
  id: string,
  onUpdate: (run: WalkForwardRunView) => void,
): Promise<WalkForwardRunView> {
  let failures = 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const run = await fetchWalkForwardRun(id);
      failures = 0;
      onUpdate(run);
      if (['completed', 'partial_failed', 'failed', 'cancelled'].includes(run.status)) return run;
    } catch (error) {
      failures += 1;
      if (failures >= 6) throw error;
    }
  }
}

export async function waitForPipeline(
  id: string,
  onUpdate: (run: PipelineRunView) => void,
): Promise<PipelineRunView> {
  let failures = 0;
  let delayMs = 500;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      const run = await fetchPipelineRun(id);
      failures = 0;
      delayMs = 500;
      onUpdate(run);
      if (['completed', 'completed_empty', 'partial_failed', 'failed', 'cancelled'].includes(run.status)) return run;
    } catch (error) {
      failures += 1;
      if (failures >= 6) throw error;
      delayMs = Math.min(2000, 500 * (failures + 1));
      console.warn('pipeline polling failed', { id, failures, error });
    }
  }
}
export const fetchPaper = () => request<PaperAccountSnapshot>('/paper');
export const createPaperAccount = (initialCapital: number, config?: Partial<PaperTradingConfig>) => request<PaperAccountSnapshot>('/paper/account', { method: 'POST', body: JSON.stringify({ initialCapital, config }) });
export const runPaperEvaluation = () => request<PaperEvaluationResult>('/paper/evaluate', { method: 'POST' });
export const closePaperPosition = (pairKey: string) => request<PaperTrade>('/paper/close', { method: 'POST', body: JSON.stringify({ pairKey }) });

// ---------------------------------------------------------------------------
// 研究与回测参数联合优化
// ---------------------------------------------------------------------------

export interface JointOptimizationRunView extends PersistedRun<JointOptimizationResult> {
  mode?: 'joint' | 'trade_only';
}

export const estimateJointOptimization = (input: {
  mode: 'joint' | 'trade_only';
  preset?: string;
  budget?: { preset?: string };
  validation?: unknown;
}) =>
  request<import('../../../shared/types').JointOptimizationBudgetEstimate>('/optimization/estimate', {
    method: 'POST',
    body: JSON.stringify({
      mode: input.mode,
      budget: input.budget ?? (input.preset ? { preset: input.preset } : undefined),
      validation: input.validation,
    }),
  });

export const createJointOptimizationRun = (input: import('../../../shared/types').JointOptimizationRequest) =>
  request<{ id: string; status: string; estimate?: import('../../../shared/types').JointOptimizationBudgetEstimate }>('/optimization/runs', { method: 'POST', body: JSON.stringify(input) });

export const fetchJointOptimizationRun = (id: string) => request<JointOptimizationRunView>(`/optimization/runs/${id}`);
export const cancelJointOptimizationRun = (id: string) => request<{ id: string; status: string }>(`/optimization/runs/${id}/cancel`, { method: 'POST' });
export const fetchJointOptimizationTrials = (id: string) => request<import('../../../shared/types').JointOptimizationTrial[]>(`/optimization/runs/${id}/trials`);
export const fetchJointOptimizationCandidates = (id: string) => request<import('../../../shared/types').ResearchCandidateResult[]>(`/optimization/runs/${id}/candidates`);
export const fetchJointOptimizationFolds = (id: string) => request<import('../../../shared/types').JointFoldMetric[][]>(`/optimization/runs/${id}/folds`);
export const fetchJointOptimizationCostScenarios = (id: string) => request<import('../../../shared/types').CostScenarioMetric[][]>(`/optimization/runs/${id}/cost-scenarios`);

export async function waitForJointOptimization(
  id: string,
  onUpdate: (run: JointOptimizationRunView) => void,
): Promise<JointOptimizationRunView> {
  let failures = 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const run = await fetchJointOptimizationRun(id);
      failures = 0;
      onUpdate(run);
      if (['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    } catch (error) {
      failures += 1;
      if (failures >= 6) throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// 休市偏离
// ---------------------------------------------------------------------------

export const fetchOffHoursSymbols = () => request<OffHoursSymbolInfo[]>('/offhours/symbols');
export const fetchOffHoursDefaultConfig = () => request<OffHoursConfig>('/offhours/config/default');
export const createOffHoursRun = (input: OffHoursRunRequest) =>
  request<OffHoursRunView>('/offhours/runs', { method: 'POST', body: JSON.stringify(input) });
export const fetchOffHoursRun = (id: string) => request<OffHoursRunView>(`/offhours/runs/${id}`);
export const fetchLatestOffHoursRun = () => request<OffHoursRunView | null>('/offhours/runs/latest');
export const cancelOffHoursRun = (id: string) =>
  request<{ id: string; status: string }>(`/offhours/runs/${id}/cancel`, { method: 'POST' });

export const createOffHoursOptimizationRun = (input: OffHoursOptimizationRequest) =>
  request<OffHoursOptimizationRunView>('/offhours/optimization/runs', { method: 'POST', body: JSON.stringify(input) });
export const fetchOffHoursOptimizationRun = (id: string) =>
  request<OffHoursOptimizationRunView>(`/offhours/optimization/runs/${id}`);
export const fetchLatestOffHoursOptimization = () =>
  request<OffHoursOptimizationRunView | null>('/offhours/optimization/runs/latest');
export const cancelOffHoursOptimizationRun = (id: string) =>
  request<{ id: string; status: string }>(`/offhours/optimization/runs/${id}/cancel`, { method: 'POST' });

export async function waitForOffHours(
  id: string,
  onUpdate: (run: OffHoursRunView) => void,
): Promise<OffHoursRunView> {
  let failures = 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const run = await fetchOffHoursRun(id);
      failures = 0;
      onUpdate(run);
      if (['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    } catch (error) {
      failures += 1;
      if (failures >= 6) throw error;
    }
  }
}

export async function waitForOffHoursOptimization(
  id: string,
  onUpdate: (run: OffHoursOptimizationRunView) => void,
): Promise<OffHoursOptimizationRunView> {
  let failures = 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const run = await fetchOffHoursOptimizationRun(id);
      failures = 0;
      onUpdate(run);
      if (['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    } catch (error) {
      failures += 1;
      if (failures >= 6) throw error;
    }
  }
}
