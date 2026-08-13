import { useEffect, useState, type ReactElement } from 'react';
import { ArrowUpRight, BarChart3, Layers3, Play, ShieldCheck, Wallet, X, Zap } from 'lucide-react';
import type {
  MarketRankingItem,
  MarketRankingSnapshot,
  OffHoursConfig,
  OffHoursResult,
  OffHoursRunView,
  OffHoursSymbolInfo,
  OffHoursOptimizationRequest,
  OffHoursOptimizationResult,
  OffHoursOptimizationRunView,
  PairResearchResult,
  PaperAccountSnapshot,
  PaperEvaluationResult,
  PipelineRunView,
  PortfolioBacktestResult,
  PortfolioBacktestConfig,
  WalkForwardBacktestResult,
  WalkForwardRunView,
  WalkForwardBacktestRequest,
  MarketUniverseFallbackPolicy,
  MarketUniverseMode,
  ResearchConfig,
  ResearchResult,
  RollingFold,
} from '../../shared/types';
import {
  BARS_PER_DAY,
  BARS_PER_HOUR,
  DEFAULT_BACKFILL_DAYS,
  DEFAULT_FDR_Q,
  DEFAULT_LOOKBACK_BARS,
  DEFAULT_MAX_LAG_BARS,
  DEFAULT_MIN_OVERLAP_BARS,
  DEFAULT_PERMUTATIONS,
  TOTAL_HISTORY_DAYS,
  DEFAULT_TRAIN_RATIO,
  RESULT_CACHE_NAMESPACE,
} from '../../shared/constants';
import { Sidebar, type AppView } from './components/layout/Sidebar';
import { Topbar } from './components/layout/Topbar';
import { money } from './lib/format';
import { BacktestPage } from './components/backtest/BacktestPage';
import { MarketsPage } from './components/markets/MarketsPage';
import { OffHoursPage } from './components/offhours/OffHoursPage';
import { PairDetailPanel } from './components/pairs/PairDetailPanel';
import { PairRankingTable } from './components/pairs/PairRankingTable';
import { PaperPage } from './components/paper/PaperPage';
import {
  cancelPipelineRun,
  closePaperPosition,
  createPaperAccount,
  createPipelineRun,
  fetchMarkets,
  fetchPaper,
  fetchPipelineRun,
  fetchLatestPipelineRun,
  fetchLatestResearchRun,
  fetchLatestBacktestRun,
  runPaperEvaluation,
  waitForPipeline,
  cancelWalkForwardRun,
  createWalkForwardRun,
  fetchWalkForwardRun,
  fetchLatestWalkForwardRun,
  waitForWalkForward,
  cancelOffHoursRun,
  createOffHoursRun,
  fetchLatestOffHoursRun,
  fetchOffHoursDefaultConfig,
  fetchOffHoursRun,
  fetchOffHoursSymbols,
  waitForOffHours,
  cancelOffHoursOptimizationRun,
  createOffHoursOptimizationRun,
  fetchLatestOffHoursOptimization,
  fetchOffHoursOptimizationRun,
  waitForOffHoursOptimization,
} from './lib/api';

const DEFAULT_BACKTEST_CONFIG: PortfolioBacktestConfig = {
  initialCapital: 100_000, feeRate: 0.00045, leverage: 1, maxPositions: 5, positionPct: 0.2,
  maxSymbolExposurePct: .3, grossNotionalPct: 2, signalZ: 2, maxHoldBars: null,
  takeProfitSigmaMult: 2, stopLossSigmaMult: 2.5, minLagEdge: .03, costFloorMultiple: 3,
  features: [], trendFilter: 'off', slippageBps: 0, seed: 1,
};

const DEFAULT_RESEARCH_CONFIG: Partial<ResearchConfig> = {
  lookbackBars: DEFAULT_LOOKBACK_BARS,
  maxLagBars: DEFAULT_MAX_LAG_BARS,
  minOverlapBars: DEFAULT_MIN_OVERLAP_BARS,
  trainRatio: DEFAULT_TRAIN_RATIO,
  fdrQ: DEFAULT_FDR_Q,
  permutations: DEFAULT_PERMUTATIONS,
  maxPairs: 50,
  minLagEdge: 0.03,
};

const PAGE_TITLES: Record<AppView, string> = { markets: 'MARKETS', research: 'LEAD-LAG LAB', backtest: 'BACKTEST', offhours: 'OFF-HOURS DEVIATION', paper: 'PAPER TRADING' };
const STAGE_LABELS: Record<string, string> = {
  snapshot: '固定市场快照', readiness: '检查行情', backfill: '采集行情', verify: '复检行情',
  research: '滚动研究', pair_backtests: '回测候选', portfolio_backtest: '组合回测', ranking: '生成评分榜', completed: '已完成',
};
const DAY_MS = 24 * 60 * 60 * 1000;
const STORAGE_NAMESPACE = `${RESULT_CACHE_NAMESPACE}.`;
const PIPELINE_RUN_STORAGE_KEY = `${STORAGE_NAMESPACE}pipelineRunId`;
const WALK_FORWARD_RUN_STORAGE_KEY = `${STORAGE_NAMESPACE}walkForwardRunId`;
const OFFHOURS_RUN_STORAGE_KEY = `${STORAGE_NAMESPACE}offHoursRunId`;
const OFFHOURS_OPTIMIZATION_STORAGE_KEY = `${STORAGE_NAMESPACE}offHoursOptimizationRunId`;
const defaultEndDate = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
// 联合优化嵌套折需要接近官方 5m 全窗口；默认用 TOTAL_HISTORY_DAYS，避免 lookback 轴装不进第 0 折。
const defaultStartDate = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - TOTAL_HISTORY_DAYS * DAY_MS).toISOString().slice(0, 10);

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/string did not match the expected pattern|does not conform to the required format/i.test(message)) return '日期格式无效，请重新选择日期（YYYY-MM-DD）';
  return message;
}

function parseUtcDateInput(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return Number.NaN;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp)) return Number.NaN;
  return new Date(timestamp).toISOString().slice(0, 10) === value ? timestamp : Number.NaN;
}

export default function App(): ReactElement {
  const [view, setView] = useState<AppView>('markets');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [markets, setMarkets] = useState<MarketRankingSnapshot | null>(null);
  const [selectedMarket, setSelectedMarket] = useState<MarketRankingItem | null>(null);
  const [research, setResearch] = useState<ResearchResult | null>(null);
  const [selectedPair, setSelectedPair] = useState<PairResearchResult | null>(null);
  const [persistedBacktest, setPersistedBacktest] = useState<PortfolioBacktestResult | null>(null);
  const [restoredResearchAt, setRestoredResearchAt] = useState<number | null>(null);
  const [restoredBacktestAt, setRestoredBacktestAt] = useState<number | null>(null);
  const [backtest, setBacktest] = useState<WalkForwardBacktestResult | null>(null);
  const [walkForward, setWalkForward] = useState<WalkForwardRunView | null>(null);
  const [pipeline, setPipeline] = useState<PipelineRunView | null>(null);
  const [paper, setPaper] = useState<PaperAccountSnapshot | null>(null);
  const [lastPaperRun, setLastPaperRun] = useState<PaperEvaluationResult | null>(null);
  const [researchConfig, setResearchConfig] = useState(DEFAULT_RESEARCH_CONFIG);
  const [backtestConfig, setBacktestConfig] = useState(DEFAULT_BACKTEST_CONFIG);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paperCapital, setPaperCapital] = useState(100_000);
  const [walkStartDate, setWalkStartDate] = useState(defaultStartDate);
  const [walkEndDate, setWalkEndDate] = useState(defaultEndDate);
  const [walkTopPairs, setWalkTopPairs] = useState(5);
  const [walkUniverseMode, setWalkUniverseMode] = useState<MarketUniverseMode>('daily_candle_notional');
  const [walkFallbackPolicy, setWalkFallbackPolicy] = useState<MarketUniverseFallbackPolicy>('strict');
  const [jointMode, setJointMode] = useState(false);
  const [offHoursCatalog, setOffHoursCatalog] = useState<OffHoursSymbolInfo[]>([]);
  const [offHoursConfig, setOffHoursConfig] = useState<OffHoursConfig | null>(null);
  const [offHoursDays, setOffHoursDays] = useState(TOTAL_HISTORY_DAYS);
  const [offHoursRun, setOffHoursRun] = useState<OffHoursRunView | null>(null);
  const [offHoursResult, setOffHoursResult] = useState<OffHoursResult | null>(null);
  const [offHoursOptimizationRun, setOffHoursOptimizationRun] = useState<OffHoursOptimizationRunView | null>(null);
  const [offHoursOptimizationResult, setOffHoursOptimizationResult] = useState<OffHoursOptimizationResult | null>(null);
  const walkForwardActive = busy || walkForward?.status === 'queued' || walkForward?.status === 'running';
  const pipelineActive = pipeline?.status === 'queued' || pipeline?.status === 'running';
  const offHoursActive = offHoursRun?.status === 'queued' || offHoursRun?.status === 'running';
  const offHoursOptimizationActive = offHoursOptimizationRun?.status === 'queued' || offHoursOptimizationRun?.status === 'running';

  useEffect(() => {
    const staleKeys: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith('hyperarbitrary.') && !key.startsWith(STORAGE_NAMESPACE)) staleKeys.push(key);
    }
    for (const key of staleKeys) localStorage.removeItem(key);
  }, []);

  useEffect(() => {
    if (view !== 'offhours') return;
    const savedId = localStorage.getItem(OFFHOURS_OPTIMIZATION_STORAGE_KEY);
    const source = savedId ? fetchOffHoursOptimizationRun(savedId) : fetchLatestOffHoursOptimization();
    void source.then((run) => {
      if (!run) return;
      setOffHoursOptimizationRun(run);
      if (run.result) setOffHoursOptimizationResult(run.result);
      if (['queued', 'running'].includes(run.status)) {
        void waitForOffHoursOptimization(run.id, (next) => {
          setOffHoursOptimizationRun(next);
          if (next.result) setOffHoursOptimizationResult(next.result);
        }).then((final) => {
          if (['failed', 'cancelled'].includes(final.status)) setError(final.error ?? `休市参数优化 ${final.status}`);
        }).finally(() => localStorage.removeItem(OFFHOURS_OPTIMIZATION_STORAGE_KEY));
      } else if (savedId) localStorage.removeItem(OFFHOURS_OPTIMIZATION_STORAGE_KEY);
    }).catch(() => { /* 优化结果不是休市页面主流程，静默忽略 */ });
  }, [view]);

  const loadMarkets = async () => {
    try { setError(null); setBusy(true); const snapshot = await fetchMarkets(); setMarkets(snapshot); if (!selectedMarket && snapshot.rankings[0]) setSelectedMarket(snapshot.rankings[0]); }
    catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const loadPaper = async () => {
    try { setPaper(await fetchPaper()); } catch (caught) { console.warn('paper snapshot unavailable', caught); }
  };

  useEffect(() => { void loadMarkets(); void loadPaper(); }, []);
  useEffect(() => { const timer = setInterval(() => { void loadPaper(); }, 60_000); return () => clearInterval(timer); }, []);

  useEffect(() => {
    let disposed = false;
    void Promise.all([fetchLatestResearchRun(), fetchLatestBacktestRun()])
      .then(([researchRun, backtestRun]) => {
        if (disposed) return;
        if (researchRun?.status === 'completed' && researchRun.result) {
          setResearch(researchRun.result);
          setSelectedPair(researchRun.result.pairs[0] ?? null);
          setRestoredResearchAt(researchRun.createdAt);
        }
        if (backtestRun?.status === 'completed' && backtestRun.result) {
          setPersistedBacktest(backtestRun.result);
          setRestoredBacktestAt(backtestRun.createdAt);
        }
      })
      .catch((caught) => console.warn('persisted research/backtest unavailable', caught));
    return () => { disposed = true; };
  }, []);

  const applyPipelineResult = (run: PipelineRunView) => {
    setPipeline(run);
    if (!run.result) return;
    setResearch(run.result.research);
    setSelectedPair(run.result.research.pairs[0] ?? null);
    if (run.result.portfolioBacktest) setPersistedBacktest(run.result.portfolioBacktest);
  };

  const applyWalkForward = (run: WalkForwardRunView) => {
    setWalkForward(run);
    if (run.result) setBacktest(run.result);
  };

  const startPipeline = async () => {
    if (!markets?.rankings.length || busy || pipelineActive) return;
    setView('research'); setError(null); setBusy(true); setPipeline(null);
    try {
      const created = await createPipelineRun({
        days: DEFAULT_BACKFILL_DAYS,
        researchConfig,
        rollingOptions: { folds: 3, trend: true },
        backtestConfig,
        runPortfolioBacktest: true,
      });
      localStorage.setItem(PIPELINE_RUN_STORAGE_KEY, created.id);
      const initial = await fetchPipelineRun(created.id);
      applyPipelineResult(initial);
      const final = await waitForPipeline(created.id, applyPipelineResult);
      applyPipelineResult(final);
      if (final.status === 'failed' || final.status === 'cancelled') setError(final.error ?? `pipeline ${final.status}`);
      localStorage.removeItem(PIPELINE_RUN_STORAGE_KEY);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally { setBusy(false); }
  };

  useEffect(() => {
    const savedId = localStorage.getItem(PIPELINE_RUN_STORAGE_KEY);
    void (async () => {
      try {
        const initial = savedId ? await fetchPipelineRun(savedId) : await fetchLatestPipelineRun();
        if (!initial) return;
        setView('research');
        applyPipelineResult(initial);
        if (['queued', 'running'].includes(initial.status)) {
          setBusy(true);
          const final = await waitForPipeline(initial.id, applyPipelineResult);
          applyPipelineResult(final);
          if (final.status === 'failed' || final.status === 'cancelled') setError(final.error ?? `pipeline ${final.status}`);
        }
        if (savedId) localStorage.removeItem(PIPELINE_RUN_STORAGE_KEY);
      } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
    })();
  }, []);

  useEffect(() => {
    const savedId = localStorage.getItem(WALK_FORWARD_RUN_STORAGE_KEY);
    void (async () => {
      try {
        const initial = savedId ? await fetchWalkForwardRun(savedId) : await fetchLatestWalkForwardRun();
        if (!initial) return;
        applyWalkForward(initial);
        if (['queued', 'running'].includes(initial.status)) {
          setView('backtest'); setBusy(true);
          const runId = savedId ?? initial.id;
          const final = await waitForWalkForward(runId, applyWalkForward);
          applyWalkForward(final);
          if (['failed', 'cancelled'].includes(final.status)) setError(final.error ?? `walk-forward ${final.status}`);
        } else if (initial.result) {
          setView('backtest');
        }
        localStorage.removeItem(WALK_FORWARD_RUN_STORAGE_KEY);
      } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
    })();
  }, []);

  // 切换到回测 tab 或退出联合优化模式时，自动加载最新 walk-forward 结果
  useEffect(() => {
    if (view !== 'backtest' || busy) return;
    void (async () => {
      try {
        const latest = await fetchLatestWalkForwardRun();
        if (latest) applyWalkForward(latest);
      } catch { /* 静默忽略，用户可手动触发 */ }
    })();
  }, [view, busy, jointMode]);

  const stopPipeline = async () => {
    if (!pipeline || !pipelineActive) return;
    try { applyPipelineResult(await cancelPipelineRun(pipeline.id)); } catch (caught) { setError(errorMessage(caught)); }
    setBusy(false);
  };
  const inspectPair = (pairItem: PairResearchResult) => { setSelectedPair(pairItem); setView('research'); };

  const startWalkForward = async () => {
    if (walkForwardActive) return;
    const startTime = parseUtcDateInput(walkStartDate);
    const endDateStart = parseUtcDateInput(walkEndDate);
    const endTime = Number.isFinite(endDateStart) ? endDateStart + DAY_MS : Number.NaN;
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) { setError('请选择有效的 UTC 回测日期区间'); return; }
    setView('backtest'); setError(null); setBusy(true); setBacktest(null); setWalkForward(null);
    const request: WalkForwardBacktestRequest = { startTime, endTime, decisionTimeUtcHour: 0, rebalanceEveryDays: 1, topPairsPerDay: walkTopPairs, marketUniverseMode: walkUniverseMode, fallbackPolicy: walkFallbackPolicy, researchConfig, rollingOptions: { folds: 3, trend: true }, backtestConfig, backfill: true };
    try {
      const created = await createWalkForwardRun(request);
      localStorage.setItem(WALK_FORWARD_RUN_STORAGE_KEY, created.id);
      const initial = await fetchWalkForwardRun(created.id);
      applyWalkForward(initial);
      const final = await waitForWalkForward(created.id, applyWalkForward);
      applyWalkForward(final);
      if (['failed', 'cancelled'].includes(final.status)) setError(final.error ?? `walk-forward ${final.status}`);
      localStorage.removeItem(WALK_FORWARD_RUN_STORAGE_KEY);
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  };

  const applyJointAsync = async (research: Partial<ResearchConfig>, backtest: PortfolioBacktestConfig, doWalkForward: boolean) => {
    setResearchConfig(research);
    setBacktestConfig(backtest);
    setJointMode(false);
    setView('backtest');

    if (!doWalkForward) {
      // 仅应用参数：加载最新一次 walk-forward 结果到回测 tab 展示
      try {
        const latest = await fetchLatestWalkForwardRun();
        if (latest) applyWalkForward(latest);
      } catch { /* 静默忽略 */ }
      return;
    }

    // setState 异步：walk-forward 请求必须显式携带刚应用的配置，不能依赖闭包里的旧 state。
    if (walkForwardActive) return;
    const startTime = parseUtcDateInput(walkStartDate);
    const endDateStart = parseUtcDateInput(walkEndDate);
    const endTime = Number.isFinite(endDateStart) ? endDateStart + DAY_MS : Number.NaN;
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) { setError('请选择有效的 UTC 回测日期区间'); return; }
    setError(null); setBusy(true); setBacktest(null); setWalkForward(null);
    const request: WalkForwardBacktestRequest = {
      startTime, endTime, decisionTimeUtcHour: 0, rebalanceEveryDays: 1, topPairsPerDay: walkTopPairs,
      marketUniverseMode: walkUniverseMode, fallbackPolicy: walkFallbackPolicy,
      researchConfig: research, rollingOptions: { folds: 3, trend: true }, backtestConfig: backtest, backfill: true,
    };
    try {
      const created = await createWalkForwardRun(request);
      localStorage.setItem(WALK_FORWARD_RUN_STORAGE_KEY, created.id);
      const initial = await fetchWalkForwardRun(created.id);
      applyWalkForward(initial);
      const final = await waitForWalkForward(created.id, applyWalkForward);
      applyWalkForward(final);
      if (['failed', 'cancelled'].includes(final.status)) setError(final.error ?? `walk-forward ${final.status}`);
      localStorage.removeItem(WALK_FORWARD_RUN_STORAGE_KEY);
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  };
  const stopWalkForward = async () => {
    if (!walkForward || !walkForwardActive) return;
    const runId = walkForward.id;
    try {
      await cancelWalkForwardRun(runId);
      applyWalkForward(await fetchWalkForwardRun(runId));
    } catch (caught) { setError(errorMessage(caught)); }
    setBusy(false);
  };

  const handleCreatePaperAccount = async (initialCapital: number) => {
    try { setError(null); setBusy(true); setPaper(await createPaperAccount(initialCapital)); setLastPaperRun(null); }
    catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const handleEvaluatePaper = async () => {
    try { setError(null); setBusy(true); setLastPaperRun(await runPaperEvaluation()); await loadPaper(); }
    catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const handleClosePaperPosition = async (pairKey: string) => {
    try { setError(null); setBusy(true); await closePaperPosition(pairKey); await loadPaper(); }
    catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };

  // 休市偏离：目录与默认参数只在首次进入该页时拉取，避免每次切 tab 都打接口。
  useEffect(() => {
    if (view !== 'offhours' || offHoursCatalog.length) return;
    void Promise.all([fetchOffHoursSymbols(), fetchOffHoursDefaultConfig()])
      .then(([catalog, defaults]) => {
        setOffHoursCatalog(catalog);
        setOffHoursConfig((current) => current ?? defaults);
      })
      .catch((caught) => setError(errorMessage(caught)));
  }, [view, offHoursCatalog.length]);

  const applyOffHours = (run: OffHoursRunView) => {
    setOffHoursRun(run);
    if (run.result) setOffHoursResult(run.result);
  };

  /**
   * 恢复历史任务时把表单一并同步回该任务的参数。
   * 否则控制面板显示默认值、结果区显示另一套口径，两边对不上。
   */
  const hydrateOffHoursForm = (run: OffHoursRunView) => {
    if (run.result) setOffHoursConfig(run.result.config);
    if (typeof run.request.days === 'number') setOffHoursDays(run.request.days);
  };

  useEffect(() => {
    const savedId = localStorage.getItem(OFFHOURS_RUN_STORAGE_KEY);
    void (async () => {
      try {
        const initial = savedId ? await fetchOffHoursRun(savedId) : await fetchLatestOffHoursRun();
        if (!initial) return;
        applyOffHours(initial);
        hydrateOffHoursForm(initial);
        if (['queued', 'running'].includes(initial.status)) {
          const final = await waitForOffHours(initial.id, applyOffHours);
          applyOffHours(final);
          hydrateOffHoursForm(final);
        }
        if (savedId) localStorage.removeItem(OFFHOURS_RUN_STORAGE_KEY);
      } catch (caught) { console.warn('persisted off-hours run unavailable', caught); }
    })();
  }, []);

  const startOffHours = async () => {
    if (offHoursActive || offHoursOptimizationActive) return;
    setView('offhours'); setError(null); setOffHoursRun(null);
    try {
      const created = await createOffHoursRun({
        days: offHoursDays,
        config: offHoursConfig ?? undefined,
        backfill: true,
      });
      localStorage.setItem(OFFHOURS_RUN_STORAGE_KEY, created.id);
      applyOffHours(created);
      const final = await waitForOffHours(created.id, applyOffHours);
      applyOffHours(final);
      if (final.status === 'failed' || final.status === 'cancelled') setError(final.error ?? `休市偏离任务 ${final.status}`);
      localStorage.removeItem(OFFHOURS_RUN_STORAGE_KEY);
    } catch (caught) { setError(errorMessage(caught)); }
  };

  const stopOffHours = async () => {
    if (!offHoursRun || !offHoursActive) return;
    try {
      await cancelOffHoursRun(offHoursRun.id);
      applyOffHours(await fetchOffHoursRun(offHoursRun.id));
    } catch (caught) { setError(errorMessage(caught)); }
  };

  const applyOffHoursOptimization = (run: OffHoursOptimizationRunView) => {
    setOffHoursOptimizationRun(run);
    if (run.result) setOffHoursOptimizationResult(run.result);
  };

  const startOffHoursOptimization = async (request: OffHoursOptimizationRequest) => {
    if (offHoursOptimizationActive || offHoursActive) return;
    setView('offhours'); setError(null); setOffHoursOptimizationResult(null);
    try {
      const created = await createOffHoursOptimizationRun(request);
      localStorage.setItem(OFFHOURS_OPTIMIZATION_STORAGE_KEY, created.id);
      applyOffHoursOptimization(created);
      const final = await waitForOffHoursOptimization(created.id, applyOffHoursOptimization);
      applyOffHoursOptimization(final);
      if (['failed', 'cancelled'].includes(final.status)) setError(final.error ?? `休市参数优化 ${final.status}`);
      localStorage.removeItem(OFFHOURS_OPTIMIZATION_STORAGE_KEY);
    } catch (caught) { setError(errorMessage(caught)); }
  };

  const stopOffHoursOptimization = async () => {
    if (!offHoursOptimizationRun || !offHoursOptimizationActive) return;
    try {
      await cancelOffHoursOptimizationRun(offHoursOptimizationRun.id);
      applyOffHoursOptimization(await fetchOffHoursOptimizationRun(offHoursOptimizationRun.id));
    } catch (caught) { setError(errorMessage(caught)); }
  };

  const applyRecommendedOffHoursConfig = (config: OffHoursConfig) => {
    setOffHoursConfig(config);
    setOffHoursResult(null);
  };

  const pipelineButtonLabel = pipelineActive && pipeline ? `${STAGE_LABELS[pipeline.stage] ?? '执行中'} ${Math.round(pipeline.progress * 100)}%` : 'RUN PIPELINE';
  const renderPipelineStatus = () => pipeline ? <div className="flex items-center gap-2 px-3 py-2 border border-primary/25 bg-primary/5 rounded-lg text-[11px] font-mono text-muted"><span className="text-primary">{STAGE_LABELS[pipeline.stage] ?? pipeline.stage}</span><b className="text-ink">{Math.round(pipeline.progress * 100)}%</b><span>{pipeline.symbols.length} symbols · ready {pipeline.readiness?.symbols.filter((item) => item.enoughBars && item.fresh).length ?? '—'}</span>{pipelineActive && <button className="ml-auto inline-flex items-center gap-1 text-button" onClick={() => void stopPipeline()}><X size={12} /> CANCEL</button>}</div> : null;
  const renderReadiness = () => {
    const rows = pipeline?.readiness?.symbols ?? [];
    if (!rows.length) return null;
    const excluded = new Map((pipeline?.excludedSymbols ?? []).map((item) => [item.symbol, item]));
    return <section className="mt-2.5 p-3 border border-hairline bg-surface-card rounded-lg overflow-x-auto"><div className="flex items-center justify-between mb-2"><span className="text-primary text-[11px] font-mono tracking-[.15em]">READINESS / DATA CUTOFF</span><span className="text-muted-soft text-[10px] font-mono">required {pipeline?.requiredBars} bars · end {pipeline ? new Date(pipeline.endTime).toISOString() : '—'}</span></div><table className="data-table min-w-[720px]"><thead><tr><th className="align-left">SYMBOL</th><th>BARS</th><th>MISSING</th><th>LATEST BAR</th><th>STALE BY</th><th>STATUS</th></tr></thead><tbody>{rows.map((item) => { const exclusion = excluded.get(item.symbol); const ready = item.enoughBars && item.fresh; return <tr key={item.symbol}><td className="align-left font-mono text-ink">{item.symbol}</td><td>{item.barCount}</td><td>{item.missingBars}</td><td className="font-mono">{item.latestTimestamp === null ? '—' : new Date(item.latestTimestamp).toISOString()}</td><td>{item.staleByMs === null ? '—' : `${Math.round(item.staleByMs / 3_600_000)}h`}</td><td className={ready ? 'text-accent-emerald' : 'text-accent-rose'}>{ready ? 'READY' : exclusion?.reason ?? 'excluded'}</td></tr>; })}</tbody></table></section>;
  };

  const renderHeader = () => {
    if (view === 'markets' || view === 'research') return <div className="flex items-center justify-end gap-4 min-w-0 ml-auto pl-5 border-l border-hairline"><div className="flex items-center justify-end gap-4 min-w-0 max-[820px]:gap-2.5">{markets && <><span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap"><Layers3 size={13} className="text-muted-soft" /> UNIVERSE <b className="text-ink font-semibold">{markets.universeCount}</b></span><span className="inline-flex items-center gap-1.5 text-primary font-medium text-[10px] font-mono tracking-wider whitespace-nowrap"><ShieldCheck size={13} /> TOP VOLUME <b className="font-semibold">{markets.eligibleCount}</b></span><span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap max-[820px]:hidden"><ArrowUpRight size={13} className="text-muted-soft" /> TOP 50 NOTIONAL <b className="text-ink font-semibold">{money(markets.rankings.reduce((sum, row) => sum + row.dayNtlVlm, 0), 1, true)}</b></span></>}</div><button className="inline-flex items-center justify-center gap-1.5 min-h-[35px] px-4 border-0 bg-primary text-on-primary font-semibold text-[11px] font-mono tracking-wider cursor-pointer rounded-lg hover:bg-primary-active disabled:opacity-45" onClick={() => void startPipeline()} disabled={!markets || busy}><Zap size={15} /> {busy ? pipelineButtonLabel : 'RUN PIPELINE'}</button></div>;
    if (view === 'backtest') return <div className="flex items-center justify-end gap-3 min-w-0 ml-auto pl-5 border-l border-hairline max-[820px]:gap-2">
      <div className="segmented shrink-0" role="tablist" aria-label="回测模式">
        <button type="button" role="tab" aria-selected={!jointMode} className={!jointMode ? 'selected' : ''} onClick={() => setJointMode(false)}>组合回测</button>
        <button type="button" role="tab" aria-selected={jointMode} className={jointMode ? 'selected' : ''} onClick={() => setJointMode(true)}>联合优化</button>
      </div>
    </div>;
    if (view === 'offhours') return <div className="flex items-center justify-end gap-4 min-w-0 ml-auto pl-5 border-l border-hairline">
      <span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap"><Layers3 size={13} className="text-muted-soft" /> SYMBOLS <b className="text-ink font-semibold">{offHoursCatalog.length > 0 ? offHoursCatalog.length : offHoursResult?.symbols.length ?? '—'}</b></span>
      <span className="inline-flex items-center gap-1.5 text-primary font-medium text-[10px] font-mono tracking-wider whitespace-nowrap max-[820px]:hidden"><ShieldCheck size={13} /> SESSIONS <b className="font-semibold">{offHoursResult?.equity.length ?? '—'}</b></span>
      <span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap max-[820px]:hidden"><ArrowUpRight size={13} className="text-muted-soft" /> NET PNL <b className="text-ink font-semibold">{offHoursResult ? money(offHoursResult.portfolio.totalPnl, 0) : '—'}</b></span>
    </div>;
    if (view === 'paper') { const account = paper?.account ?? null; return <div className="flex items-center justify-end gap-4 min-w-0 ml-auto pl-5 border-l border-hairline">
      <span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap"><Play size={13} className="text-muted-soft" /> SCHEDULER <b className="text-ink font-semibold">{paper?.schedulerEnabled ? 'ON' : 'OFF'}</b></span>{account ? <button className="inline-flex items-center justify-center gap-1.5 min-h-[35px] px-4 border-0 bg-primary text-on-primary font-semibold text-[11px] font-mono cursor-pointer rounded-lg disabled:opacity-45" onClick={() => void handleEvaluatePaper()} disabled={busy}><Play size={15} /> {busy ? 'EVALUATING…' : 'RUN EVALUATION'}</button> : <label className="inline-flex items-center gap-1 px-2 border border-hairline bg-surface-card text-muted text-[11px] font-mono rounded-lg"><span>$</span><input type="number" min={1000} step={1000} value={paperCapital} onChange={(event) => setPaperCapital(Number(event.target.value))} className="w-20 border-0 outline-0 bg-transparent text-ink text-[11px] font-mono" /><button className="inline-flex items-center gap-1.5 min-h-[35px] px-4 border-0 bg-primary text-on-primary font-semibold text-[11px] font-mono cursor-pointer rounded-lg disabled:opacity-45" onClick={() => void handleCreatePaperAccount(paperCapital)} disabled={busy}><Wallet size={15} /> CREATE ACCOUNT</button></label>}</div>; }
    return null;
  };

  const renderResearch = () => {
    const folds: RollingFold[] = research && 'folds' in research ? (research as ResearchResult & { folds: RollingFold[] }).folds : [];
    const portfolioBacktest = pipeline?.result?.portfolioBacktest ?? persistedBacktest;
    return <div className="p-2 min-[1120px]:flex-1 min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col min-[1120px]:overflow-hidden">
      <section className="flex items-center justify-between gap-5 mt-4 px-4 py-3 border border-hairline bg-surface-card rounded-lg min-[1120px]:mt-1 max-[820px]:flex-col max-[820px]:items-start"><div className="flex items-center gap-3.5 flex-wrap"><span className="text-primary font-medium text-[11px] font-mono tracking-[.15em]">SCAN SETTINGS</span><label className="text-muted text-[11px] font-mono whitespace-nowrap">LOOKBACK BARS <input type="number" value={researchConfig.lookbackBars} min={60 * BARS_PER_HOUR} max={2500 * BARS_PER_HOUR} onChange={(event) => setResearchConfig({ ...researchConfig, lookbackBars: Number(event.target.value) })} className="w-16 px-1 py-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono rounded-md" /></label><label className="text-muted text-[11px] font-mono whitespace-nowrap">MAX LAG BARS <input type="number" value={researchConfig.maxLagBars} min={1} max={BARS_PER_DAY} onChange={(event) => setResearchConfig({ ...researchConfig, maxLagBars: Number(event.target.value) })} className="w-14 px-1 py-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono rounded-md" /></label><label className="text-muted text-[11px] font-mono whitespace-nowrap">FDR Q <input type="number" value={researchConfig.fdrQ} min={0.01} max={1} step={0.01} onChange={(event) => setResearchConfig({ ...researchConfig, fdrQ: Number(event.target.value) })} className="w-14 px-1 py-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono rounded-md" /></label><label className="text-muted text-[11px] font-mono whitespace-nowrap">PERMUTATIONS <input type="number" value={researchConfig.permutations} min={0} max={1000} step={50} onChange={(event) => setResearchConfig({ ...researchConfig, permutations: Number(event.target.value) })} className="w-16 px-1 py-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono rounded-md" /></label></div><p className="m-0 text-muted-soft text-[11px]">Top 50 snapshot locked per run · {markets?.eligibleCount ?? '—'} markets · 1 bar = 5m</p></section>
      {renderPipelineStatus()}
      {renderReadiness()}
      <section className="grid grid-cols-5 gap-2.5 pt-2.5 max-[520px]:grid-cols-2"><div className="metric-card"><small>HYPOTHESES TESTED</small><strong>{research?.summary.hypothesisCount ?? '—'}</strong><span>all folds</span></div><div className="metric-card"><small>FDR PASSED</small><strong className="text-accent-emerald">{research?.summary.fdrPassedCount ?? '—'}</strong><span>q ≤ {research?.config.fdrQ ?? researchConfig.fdrQ}</span></div><div className="metric-card"><small>PERMUTATION PASSED</small><strong>{research?.summary.permutationPassedCount ?? '—'}</strong><span>all folds</span></div><div className="metric-card"><small>RANKED PAIRS</small><strong>{research?.summary.rankedCandidateCount ?? research?.pairs.length ?? '—'}</strong><span>{research ? `${research.summary.stableCandidateCount ?? 0} strictly validated` : 'continuous score'}</span></div><div className="metric-card"><small>EXCLUDED SYMBOLS</small><strong>{pipeline?.excludedSymbols.length ?? '—'}</strong><span>readiness</span></div></section>
      {folds.length > 0 && <section className="mt-2.5 p-3 border border-hairline bg-surface-card rounded-lg overflow-x-auto"><div className="text-primary text-[11px] font-mono tracking-[.15em] mb-2">FOLD FUNNEL</div><table className="data-table min-w-[720px]"><thead><tr><th>FOLD</th><th>HYPOTHESES</th><th>SCORED PAIRS</th><th>FDR</th><th>PERMUTATION</th><th>VALIDATED</th></tr></thead><tbody>{folds.map((fold) => <tr key={fold.foldIndex}><td>{fold.foldIndex + 1}</td><td>{fold.hypothesisCount}</td><td>{fold.rankedCandidates ?? fold.candidates}</td><td>{fold.fdrPassedCount}</td><td>{fold.permutationPassedCount}</td><td>{fold.candidates}</td></tr>)}</tbody></table></section>}
      {portfolioBacktest && <section className="mt-2.5 p-3 border border-accent-blue/25 bg-surface-card rounded-lg overflow-x-auto"><div className="flex items-center justify-between mb-2"><span className="text-accent-blue text-[11px] font-mono tracking-[.15em]">PORTFOLIO BACKTEST</span><span className="text-muted-soft text-[10px] font-mono">{pipeline?.result?.portfolioBacktest ? 'CURRENT PIPELINE' : `RESTORED ${restoredBacktestAt ? new Date(restoredBacktestAt).toISOString() : ''}`} · {portfolioBacktest.datasetVersion ?? 'incomplete dataset'}</span></div><div className="flex flex-wrap gap-4 text-[11px] font-mono text-muted"><span>return <b className="text-ink">{portfolioBacktest.metrics.totalReturnPct.toFixed(2)}%</b></span><span>Sharpe <b className="text-ink">{portfolioBacktest.metrics.sharpe?.toFixed(2) ?? '—'}</b></span><span>drawdown <b className="text-ink">{portfolioBacktest.metrics.maxDrawdownPct.toFixed(2)}%</b></span><span>trades <b className="text-ink">{portfolioBacktest.metrics.tradeCount}</b></span><span>engine <b className="text-ink">{portfolioBacktest.featureEngineVersion ?? '—'}</b></span></div><table className="data-table min-w-[560px] mt-2"><thead><tr><th className="align-left">PAIR CONTRIBUTION</th><th>TRADES</th><th>PNL</th><th>RETURN</th></tr></thead><tbody>{portfolioBacktest.pairContributions.map((item) => <tr key={item.pairId}><td className="align-left font-mono">{item.pairId}</td><td>{item.tradeCount}</td><td>{item.pnl.toFixed(2)}</td><td>{item.returnPct.toFixed(2)}%</td></tr>)}</tbody></table></section>}
      <div className="grid grid-cols-[minmax(0,1fr)_330px] gap-3 mt-2.5 min-[1120px]:flex-1 min-[1120px]:min-h-0 max-[1120px]:grid-cols-1"><section className="border border-hairline bg-surface-card rounded-xl min-w-0 overflow-hidden"><div className="flex items-center justify-between gap-4 px-4 py-3 border-b border-hairline"><div><span className="text-primary font-medium text-[11px] font-mono tracking-[.15em]">PAIR RANKING</span><h2 className="mt-1 text-primary text-sm font-bold">Research score + pair diagnostics</h2></div><span className="text-muted-soft text-[11px] font-mono">{research ? `${restoredResearchAt && !pipeline?.result ? `restored ${new Date(restoredResearchAt).toISOString()} · ` : ''}${research.datasetVersion ?? 'incomplete dataset'} · cutoff ${research.dataCutoff ? new Date(research.dataCutoff).toISOString() : '—'} · ${research.featureEngineVersion ?? '—'}` : 'run a pipeline to populate'}</span></div>{research && <PairRankingTable pairs={research.pairs} ranking={pipeline?.result?.ranking ?? null} selected={selectedPair?.pairId ?? null} onSelect={setSelectedPair} onInspect={inspectPair} />}</section><PairDetailPanel pair={selectedPair} onClose={() => setSelectedPair(null)} onInspect={inspectPair} /></div>
    </div>;
  };

  const renderView = () => {
    if (view === 'markets') return <MarketsPage snapshot={markets} selected={selectedMarket?.symbol ?? null} onSelect={setSelectedMarket} onClearSelection={() => setSelectedMarket(null)} />;
    if (view === 'backtest') return <BacktestPage result={backtest} run={walkForward} config={backtestConfig} researchConfig={researchConfig} onConfigChange={setBacktestConfig} onResearchConfigChange={setResearchConfig} startDate={walkStartDate} endDate={walkEndDate} topPairsPerDay={walkTopPairs} marketUniverseMode={walkUniverseMode} fallbackPolicy={walkFallbackPolicy} onStart={startWalkForward} onCancel={() => void stopWalkForward()} onStartDateChange={setWalkStartDate} onEndDateChange={setWalkEndDate} onTopPairsChange={setWalkTopPairs} onUniverseModeChange={setWalkUniverseMode} onFallbackPolicyChange={setWalkFallbackPolicy} busy={walkForwardActive} jointMode={jointMode} onJointApply={(r, b) => void applyJointAsync(r, b, false)} onJointApplyAndWalkForward={(r, b) => void applyJointAsync(r, b, true)} />;
    if (view === 'offhours') return offHoursConfig
      ? <OffHoursPage catalog={offHoursCatalog} result={offHoursResult} run={offHoursRun} config={offHoursConfig} days={offHoursDays} busy={offHoursActive} onConfigChange={setOffHoursConfig} onDaysChange={setOffHoursDays} onRun={() => void startOffHours()} onCancel={() => void stopOffHours()} optimizationRun={offHoursOptimizationRun} optimizationResult={offHoursOptimizationResult} optimizationBusy={offHoursOptimizationActive} onStartOptimization={(request) => void startOffHoursOptimization(request)} onCancelOptimization={() => void stopOffHoursOptimization()} onApplyOptimization={applyRecommendedOffHoursConfig} />
      : <div className="empty-state mt-10">加载休市偏离标的与默认参数…</div>;
    if (view === 'paper') return <PaperPage snapshot={paper} lastRun={lastPaperRun} busy={busy} onCreate={(capital) => void handleCreatePaperAccount(capital)} onEvaluate={() => void handleEvaluatePaper()} onClosePosition={(key) => void handleClosePaperPosition(key)} />;
    return renderResearch();
  };

  return <div className="min-h-screen min-[1120px]:h-screen min-[1120px]:min-h-0"><Sidebar view={view} open={sidebarOpen} onChange={setView} onClose={() => setSidebarOpen(false)} onOpen={() => setSidebarOpen(true)} /><div className="min-h-screen ml-[52px] max-[820px]:ml-0 min-[1120px]:h-full min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col"><Topbar title={PAGE_TITLES[view]}>{renderHeader()}</Topbar><div className="max-w-[1660px] mx-auto w-full min-[1120px]:flex-1 min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col min-[1120px]:overflow-hidden">{error && <div className="flex items-center justify-between gap-3 mt-4 mx-8 px-3 py-2.5 border border-accent-rose/40 bg-accent-rose/9 text-[#f2a0a0] text-[11px] rounded-lg shrink-0"><span>{error}</span><button className="border-0 bg-transparent text-inherit cursor-pointer text-lg" onClick={() => setError(null)}>×</button></div>}{renderView()}</div></div></div>;
}
