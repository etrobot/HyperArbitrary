import type {
  BackfillRun,
  CandleBar,
  MarketRankingSnapshot,
  PaperAccountSnapshot,
  PaperEvaluationResult,
  PaperTrade,
  PaperTradingConfig,
  ResearchResult,
  PairResearchResult,
  PortfolioBacktestConfig,
  PortfolioBacktestResult,
} from '../../../shared/types';

const API = '/api';
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { headers: { 'content-type': 'application/json' }, ...init });
  const payload = await response.json() as T & { detail?: string };
  if (!response.ok) throw new Error(payload.detail ?? `API ${response.status}`);
  return payload;
}
export const fetchMarkets = () => request<MarketRankingSnapshot>('/markets');
export const fetchCandles = (symbol: string, hours = 72) => request<CandleBar[]>(`/data/candles?symbol=${encodeURIComponent(symbol)}&hours=${hours}`);
export const createBackfillRun = (days = 210, symbols?: string[]) => request<BackfillRun>('/data/backfill/runs', { method: 'POST', body: JSON.stringify({ days, symbols }) });
export const fetchBackfillRun = (id: string) => request<BackfillRun>(`/data/backfill/runs/${id}`);
export const cancelBackfillRun = (id: string) => request<{ id: string; status: string }>(`/data/backfill/runs/${id}/cancel`, { method: 'POST' });
interface TaskResponse<T> { id: string; cacheHit?: boolean; status?: string; result?: T }
interface TaskState<T> { id: string; status: string; progress: number; result?: T; error?: string | null }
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
export const runBacktest = async (pair: PairResearchResult, config: Partial<PortfolioBacktestConfig> = {}) => {
  const response = await request<TaskResponse<PortfolioBacktestResult>>('/backtest/runs', { method: 'POST', body: JSON.stringify({ pairs: [pair], config }) });
  return waitForRun(`/backtest/runs/${response.id}`, response);
};
export const fetchPaper = () => request<PaperAccountSnapshot>('/paper');
export const createPaperAccount = (initialCapital: number, config?: Partial<PaperTradingConfig>) => request<PaperAccountSnapshot>('/paper/account', { method: 'POST', body: JSON.stringify({ initialCapital, config }) });
export const runPaperEvaluation = () => request<PaperEvaluationResult>('/paper/evaluate', { method: 'POST' });
export const closePaperPosition = (pairKey: string) => request<PaperTrade>('/paper/close', { method: 'POST', body: JSON.stringify({ pairKey }) });
