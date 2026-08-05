import type {
  BackfillRun,
  BackfillSummary,
  BacktestResult,
  CandleBar,
  DataCoverage,
  MarketRankingSnapshot,
  PaperAccountSnapshot,
  PaperEvaluationResult,
  PaperTrade,
  PaperTradingConfig,
  ResearchResult,
} from '../../../shared/types';

const API = '/api';
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { headers: { 'content-type': 'application/json' }, ...init });
  const payload = await response.json() as T & { detail?: string };
  if (!response.ok) throw new Error(payload.detail ?? `API ${response.status}`);
  return payload;
}
export const fetchMarkets = (refresh = false) => request<MarketRankingSnapshot>(`/markets${refresh ? '?refresh=true' : ''}`);
export const fetchCandles = (symbol: string, hours = 72) => request<CandleBar[]>(`/data/candles?symbol=${encodeURIComponent(symbol)}&hours=${hours}`);
export const fetchDataCoverage = (days = 210) => request<DataCoverage>(`/data/coverage?days=${days}`);
export const createBackfillRun = (days = 210, symbols?: string[]) => request<BackfillRun>('/data/backfill/runs', { method: 'POST', body: JSON.stringify({ days, symbols }) });
export const fetchBackfillRun = (id: string) => request<BackfillRun>(`/data/backfill/runs/${id}`);
export const cancelBackfillRun = (id: string) => request<{ id: string; status: string }>(`/data/backfill/runs/${id}/cancel`, { method: 'POST' });
// 兼容旧的同步回补（v0）
export const runDataBackfill = (days = 210, symbols?: string[]) => request<BackfillSummary>('/data/backfill', { method: 'POST', body: JSON.stringify({ days, symbols }) });
export const runResearch = (symbols: string[], config?: Record<string, unknown>) => request<ResearchResult>('/research', { method: 'POST', body: JSON.stringify({ symbols, config }) });
export const runBacktest = (pair: ResearchResult['pairs'][number], config?: Record<string, unknown>) => request<BacktestResult>('/backtest', { method: 'POST', body: JSON.stringify({ pair, config }) });
export const fetchPaper = () => request<PaperAccountSnapshot>('/paper');
export const createPaperAccount = (initialCapital: number, config?: Partial<PaperTradingConfig>) => request<PaperAccountSnapshot>('/paper/account', { method: 'POST', body: JSON.stringify({ initialCapital, config }) });
export const runPaperEvaluation = () => request<PaperEvaluationResult>('/paper/evaluate', { method: 'POST' });
export const closePaperPosition = (pairKey: string) => request<PaperTrade>('/paper/close', { method: 'POST', body: JSON.stringify({ pairKey }) });
