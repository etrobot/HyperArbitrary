import { useEffect, useState, type ReactElement } from 'react';
import type {
  BackfillRun,
  BackfillSummary,
  BacktestConfig,
  BacktestResult,
  DataCoverage,
  MarketRankingItem,
  MarketRankingSnapshot,
  PairResearchResult,
  PaperAccountSnapshot,
  PaperEvaluationResult,
  ResearchConfig,
  ResearchResult,
} from '../../shared/types';
import { Sidebar, type AppView } from './components/layout/Sidebar';
import { Topbar } from './components/layout/Topbar';
import { BacktestPage } from './components/backtest/BacktestPage';
import { BackfillProgressBar } from './components/data/BackfillProgressBar';
import { DataStatusPage } from './components/data/DataStatusPage';
import { MarketsPage } from './components/markets/MarketsPage';
import { PairDetailPanel } from './components/pairs/PairDetailPanel';
import { PairRankingTable } from './components/pairs/PairRankingTable';
import { PaperPage } from './components/paper/PaperPage';
import {
  cancelBackfillRun,
  closePaperPosition,
  createBackfillRun,
  createPaperAccount,
  fetchBackfillRun,
  fetchDataCoverage,
  fetchMarkets,
  fetchPaper,
  runBacktest,
  runPaperEvaluation,
  runResearch,
} from './lib/api';

const DEFAULT_BACKTEST_CONFIG: BacktestConfig = {
  initialCapital: 100_000,
  feeRate: 0.00045,
  maxPositions: 5,
  positionPct: 0.2,
  signalZ: 2,
  maxHoldBars: null,
  takeProfitPct: 0.03,
  stopLossPct: 0.02,
};

const DEFAULT_RESEARCH_CONFIG: Partial<ResearchConfig> = {
  lookbackBars: 720,
  maxLagBars: 6,
  minOverlapBars: 240,
  trainRatio: 0.6,
  fdrQ: 0.1,
  permutations: 200,
  maxPairs: 50,
  minLagEdge: 0.03,
};

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export default function App(): ReactElement {
  const [view, setView] = useState<AppView>('markets');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [markets, setMarkets] = useState<MarketRankingSnapshot | null>(null);
  const [selectedMarket, setSelectedMarket] = useState<MarketRankingItem | null>(null);
  const [research, setResearch] = useState<ResearchResult | null>(null);
  const [coverage, setCoverage] = useState<DataCoverage | null>(null);
  const [backfill, setBackfill] = useState<BackfillSummary | null>(null);
  const [backfillRun, setBackfillRun] = useState<BackfillRun | null>(null);
  const [dataBusy, setDataBusy] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [selectedPair, setSelectedPair] = useState<PairResearchResult | null>(null);
  const [backtest, setBacktest] = useState<BacktestResult | null>(null);
  const [paper, setPaper] = useState<PaperAccountSnapshot | null>(null);
  const [lastPaperRun, setLastPaperRun] = useState<PaperEvaluationResult | null>(null);
  const [researchConfig, setResearchConfig] = useState(DEFAULT_RESEARCH_CONFIG);
  const [backtestConfig, setBacktestConfig] = useState(DEFAULT_BACKTEST_CONFIG);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadMarkets = async (refresh = false) => {
    try { setError(null); setBusy(true); const snapshot = await fetchMarkets(refresh); setMarkets(snapshot); if (!selectedMarket && snapshot.rankings[0]) setSelectedMarket(snapshot.rankings[0]); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const loadPaper = async () => {
    try { const snapshot = await fetchPaper(); setPaper(snapshot); } catch { /* 静默允许，页面由用户触发重试 */ }
  };

  const loadCoverage = async () => {
    try { setDataError(null); setDataBusy(true); const c = await fetchDataCoverage(); setCoverage(c); } catch (caught) { setDataError(errorMessage(caught)); } finally { setDataBusy(false); }
  };
  // 创建异步回补任务并轮询到结束；全程不阻塞请求，进度实时落回 state。
  const beginBackfillPoll = async (days: number): Promise<BackfillRun> => {
    const created = await createBackfillRun(days);
    setBackfillRun(created);
    let run = created;
    for (;;) {
      run = await fetchBackfillRun(run.id);
      setBackfillRun(run);
      if (run.status !== 'running') return run;
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  };
  const startBackfill = async () => {
    try { setDataError(null); setDataBusy(true); const run = await beginBackfillPoll(210); setBackfill(run.result); await loadCoverage(); } catch (caught) { setDataError(errorMessage(caught)); } finally { setDataBusy(false); }
  };
  const cancelBackfill = async () => {
    if (!backfillRun) return;
    try { await cancelBackfillRun(backfillRun.id); const run = await fetchBackfillRun(backfillRun.id); setBackfillRun(run); } catch { /* ignore */ }
  };
  useEffect(() => { void loadMarkets(); void loadPaper(); void loadCoverage(); }, []);
  // 60s 定时轮询 paper 账本，模拟小时评估和价格变动
  useEffect(() => {
    const timer = setInterval(() => { void loadPaper(); }, 60_000);
    return () => clearInterval(timer);
  }, []);

  const runResearchCore = async () => {
    const symbols = markets?.rankings.map((item) => item.symbol) ?? [];
    const result = await runResearch(symbols, researchConfig as Record<string, unknown>);
    setResearch(result); setSelectedPair(result.pairs[0] ?? null); setBacktest(null);
  };
  // 自动补齐行情（异步 + 进度）后继续研究；覆盖完整则跳过获取直接研究。
  const startResearch = async () => {
    if (!markets?.rankings.length) return;
    setView('research'); setError(null); setBusy(true);
    try {
      const cov = await fetchDataCoverage(210);
      if (cov && !cov.complete) {
        const run = await beginBackfillPoll(210);
        setBackfill(run.result);
        await loadCoverage();
        if (run.status !== 'completed' && run.status !== 'partial_failed') {
          throw new Error(run.error ?? `行情补齐未完成：${run.status}`);
        }
      }
      await runResearchCore();
    } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const openBacktest = (pairItem: PairResearchResult) => { setSelectedPair(pairItem); setBacktest(null); setView('backtest'); };
  const executeBacktest = async () => {
    if (!selectedPair) return;
    try { setError(null); setBusy(true); setBacktest(await runBacktest(selectedPair, backtestConfig as unknown as Record<string, unknown>)); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };

  const handleCreatePaperAccount = async (initialCapital: number) => {
    try { setError(null); setBusy(true); const snapshot = await createPaperAccount(initialCapital); setPaper(snapshot); setLastPaperRun(null); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const handleEvaluatePaper = async () => {
    try { setError(null); setBusy(true); const run = await runPaperEvaluation(); setLastPaperRun(run); await loadPaper(); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const handleClosePaperPosition = async (pairKey: string) => {
    try { setError(null); setBusy(true); await closePaperPosition(pairKey); await loadPaper(); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };

  const renderView = () => {
    if (view === 'markets') return <MarketsPage snapshot={markets} selected={selectedMarket?.symbol ?? null} onSelect={setSelectedMarket} onClearSelection={() => setSelectedMarket(null)} onResearch={() => void startResearch()} busy={busy} />;
    if (view === 'data') return <DataStatusPage coverage={coverage} running={backfillRun} lastBackfill={backfill} busy={dataBusy} onRefresh={() => void loadCoverage()} onStartBackfill={() => void startBackfill()} onCancelBackfill={() => void cancelBackfill()} />;
    if (view === 'backtest') return <BacktestPage pair={selectedPair} result={backtest} config={backtestConfig} onConfigChange={setBacktestConfig} onRun={() => void executeBacktest()} busy={busy} />;
    if (view === 'paper') return <PaperPage snapshot={paper} lastRun={lastPaperRun} busy={busy} onCreate={(cap) => void handleCreatePaperAccount(cap)} onEvaluate={() => void handleEvaluatePaper()} onClosePosition={(key) => void handleClosePaperPosition(key)} />;
    return <div className="page-content"><section className="hero"><div><span className="eyebrow">LEAD-LAG DISCOVERY / 02</span><h1>Research <em>Lab</em></h1><p>在成交额 Top 50 的共同时间轴上搜索方向性 lag，并用验证集、FDR 和循环置换检验筛选。</p></div><button className="primary-button" onClick={() => void startResearch()} disabled={!markets || busy}>{busy ? 'RUNNING…' : 'RUN RESEARCH'}</button></section><section className="research-toolbar"><div className="research-settings"><span className="eyebrow">SCAN SETTINGS</span><label>LOOKBACK <input type="number" value={researchConfig.lookbackBars} min={240} max={2000} onChange={(e) => setResearchConfig({ ...researchConfig, lookbackBars: Number(e.target.value) })} /></label><label>MAX LAG <input type="number" value={researchConfig.maxLagBars} min={1} max={24} onChange={(e) => setResearchConfig({ ...researchConfig, maxLagBars: Number(e.target.value) })} /> h</label><label>FDR Q <input type="number" value={researchConfig.fdrQ} min={0.01} max={1} step={0.01} onChange={(e) => setResearchConfig({ ...researchConfig, fdrQ: Number(e.target.value) })} /></label><label>PERMUTATIONS <input type="number" value={researchConfig.permutations} min={0} max={1000} step={50} onChange={(e) => setResearchConfig({ ...researchConfig, permutations: Number(e.target.value) })} /></label></div><p>研究标的：成交额 Top 50（当前 <b>{markets?.eligibleCount ?? '—'}</b> 个） · return basis 会在 BTC 参与时自动切换 residual / raw。</p></section><section className="research-summary"><div><small>HYPOTHESES TESTED</small><strong>{research?.summary.hypothesisCount ?? '—'}</strong><span>ordered pairs × lag</span></div><div><small>FDR PASSED</small><strong className="positive-text">{research?.summary.fdrPassedCount ?? '—'}</strong><span>q ≤ {research?.config.fdrQ ?? researchConfig.fdrQ}</span></div><div><small>CONFIRMED PAIRS</small><strong>{research?.summary.pairCount ?? '—'}</strong><span>permutation p ≤ 0.05</span></div><div><small>SURVIVOR BIAS</small><strong className="amber-text">{research ? 'ON' : '—'}</strong><span>Top 50 fixed in history</span></div></section><div className="research-layout"><section className="content-panel"><div className="section-heading"><div><span className="eyebrow">PAIR RANKING</span><h2>Validated transmission</h2></div><span className="heading-status">{research ? `generated ${new Date(research.generatedAt).toLocaleTimeString()}` : 'run a scan to populate'}</span></div>{research && <PairRankingTable pairs={research.pairs} selected={selectedPair?.pairId ?? null} onSelect={setSelectedPair} onBacktest={openBacktest} />}</section><PairDetailPanel pair={selectedPair} onClose={() => setSelectedPair(null)} onBacktest={openBacktest} /></div></div>;
  };

  return <div className="app-shell"><Sidebar view={view} open={sidebarOpen} onChange={setView} onClose={() => setSidebarOpen(false)} onOpen={() => setSidebarOpen(true)} /><div className="app-main"><Topbar capturedAt={markets?.capturedAt ?? null} universeCount={markets?.universeCount ?? null} eligibleCount={markets?.eligibleCount ?? null} refreshing={busy} onRefresh={() => void loadMarkets(true)} coveragePct={coverage ? coverage.overallCoverageRatio : null} onOpenData={() => setView('data')} /><div className="mobile-nav-spacer" /><div className="view-frame">{error && <div className="error-banner"><span>{error}</span><button onClick={() => setError(null)}>×</button></div>}{renderView()}<BackfillProgressBar run={backfillRun} onCancel={() => void cancelBackfill()} /></div></div></div>;
}
