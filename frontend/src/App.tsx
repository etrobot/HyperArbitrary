import { useEffect, useState, type ReactElement } from 'react';
import { ArrowUpRight, BarChart3, Layers3, Play, ShieldCheck, Wallet, Zap } from 'lucide-react';
import type {
  MarketRankingItem,
  MarketRankingSnapshot,
  PairResearchResult,
  PaperAccountSnapshot,
  PaperEvaluationResult,
  ResearchConfig,
  ResearchResult,
  PortfolioBacktestConfig,
  PortfolioBacktestResult,
} from '../../shared/types';
import { Sidebar, type AppView } from './components/layout/Sidebar';
import { Topbar } from './components/layout/Topbar';
import { money } from './lib/format';
import { BacktestPage } from './components/backtest/BacktestPage';
import { MarketsPage } from './components/markets/MarketsPage';
import { PairDetailPanel } from './components/pairs/PairDetailPanel';
import { PairRankingTable } from './components/pairs/PairRankingTable';
import { PaperPage } from './components/paper/PaperPage';
import {
  closePaperPosition,
  createPaperAccount,
  fetchMarkets,
  fetchPaper,
  runBacktest,
  runPaperEvaluation,
  runResearch,
} from './lib/api';

const DEFAULT_BACKTEST_CONFIG: PortfolioBacktestConfig = {
  initialCapital: 100_000,
  feeRate: 0.00045,
  leverage: 1, maxPositions: 5,
  positionPct: 0.2,
  maxSymbolExposurePct: .3, grossNotionalPct: 2,
  signalZ: 2,
  maxHoldBars: null,
  takeProfitSigmaMult: 2, stopLossSigmaMult: 2.5,
  minLagEdge: .03, costFloorMultiple: 3, features: [], trendFilter: 'off', slippageBps: 0, seed: 1,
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

const PAGE_TITLES: Record<AppView, string> = {
  markets: 'MARKETS',
  research: 'LEAD-LAG LAB',
  backtest: 'BACKTEST',
  paper: 'PAPER TRADING',
};

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export default function App(): ReactElement {
  const [view, setView] = useState<AppView>('markets');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [markets, setMarkets] = useState<MarketRankingSnapshot | null>(null);
  const [selectedMarket, setSelectedMarket] = useState<MarketRankingItem | null>(null);
  const [research, setResearch] = useState<ResearchResult | null>(null);
  const [selectedPair, setSelectedPair] = useState<PairResearchResult | null>(null);
  const [backtest, setBacktest] = useState<PortfolioBacktestResult | null>(null);
  const [paper, setPaper] = useState<PaperAccountSnapshot | null>(null);
  const [lastPaperRun, setLastPaperRun] = useState<PaperEvaluationResult | null>(null);
  const [researchConfig, setResearchConfig] = useState(DEFAULT_RESEARCH_CONFIG);
  const [backtestConfig, setBacktestConfig] = useState(DEFAULT_BACKTEST_CONFIG);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paperCapital, setPaperCapital] = useState(100_000);

  const loadMarkets = async () => {
    try { setError(null); setBusy(true); const snapshot = await fetchMarkets(); setMarkets(snapshot); if (!selectedMarket && snapshot.rankings[0]) setSelectedMarket(snapshot.rankings[0]); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const loadPaper = async () => {
    try { const snapshot = await fetchPaper(); setPaper(snapshot); } catch { /* 静默允许，页面由用户触发重试 */ }
  };

  useEffect(() => { void loadMarkets(); void loadPaper(); }, []);
  useEffect(() => {
    const timer = setInterval(() => { void loadPaper(); }, 60_000);
    return () => clearInterval(timer);
  }, []);
  const runResearchCore = async () => {
    const symbols = markets?.rankings.map((item) => item.symbol) ?? [];
    const result = await runResearch(symbols, researchConfig as Record<string, unknown>);
    setResearch(result); setSelectedPair(result.pairs[0] ?? null); setBacktest(null);
  };
  const startResearch = async () => {
    if (!markets?.rankings.length) return;
    setView('research'); setError(null); setBusy(true);
    try { await runResearchCore(); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };
  const openBacktest = (pairItem: PairResearchResult) => { setSelectedPair(pairItem); setBacktest(null); setView('backtest'); };
  const executeBacktest = async () => {
    if (!selectedPair) return;
    try { setError(null); setBusy(true); setBacktest(await runBacktest(selectedPair, backtestConfig)); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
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

  const renderHeader = () => {
    if (view === 'markets') return <div className="flex items-center justify-end gap-4 min-w-0 ml-auto pl-5 border-l border-hairline"><div className="flex items-center justify-end gap-4 min-w-0 max-[820px]:gap-2.5 max-[520px]:gap-2">{markets && <><span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap max-[520px]:text-[9px]"><Layers3 size={13} className="text-muted-soft" /> UNIVERSE <b className="text-ink font-semibold"> {markets.universeCount ?? '—'}</b></span><span className="inline-flex items-center gap-1.5 text-primary font-medium text-[10px] font-mono tracking-wider whitespace-nowrap max-[520px]:text-[9px]"><ShieldCheck size={13} /> TOP VOLUME <b className="font-semibold">{markets.eligibleCount ?? '—'}</b></span><span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap max-[520px]:text-[9px] max-[820px]:hidden"><ArrowUpRight size={13} className="text-muted-soft" /> TOP 50 NOTIONAL <b className="text-ink font-semibold">{money(markets.rankings.reduce((s, r) => s + r.dayNtlVlm, 0), 1, true)}</b></span><span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap max-[520px]:text-[9px] max-[820px]:hidden"><BarChart3 size={13} className="text-muted-soft" /> TOP MARKET <b className="text-ink font-semibold">{markets.rankings[0]?.displaySymbol ?? markets.rankings[0]?.symbol ?? '—'}</b></span></>}</div><button className="inline-flex items-center justify-center gap-1.5 min-h-[35px] px-4 border-0 bg-primary text-on-primary font-semibold text-[11px] font-mono tracking-wider cursor-pointer rounded-lg hover:bg-primary-active disabled:opacity-45 disabled:cursor-wait disabled:bg-[#3a3a1f] disabled:text-muted max-[520px]:min-h-[30px] max-[520px]:px-2 max-[520px]:text-[9px]" onClick={() => void startResearch()} disabled={!markets || busy}><Zap size={15} /> {busy ? 'RUNNING…' : 'RUN RESEARCH'}</button></div>;
    if (view === 'research') return <div className="flex items-center justify-end gap-4 min-w-0 ml-auto pl-5 border-l border-hairline"><div className="flex items-center justify-end gap-4 min-w-0"><span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap"><Layers3 size={13} className="text-muted-soft" /> RESEARCH POOL <b className="text-ink font-semibold">{markets?.eligibleCount ?? '—'}</b></span></div><button className="inline-flex items-center justify-center gap-1.5 min-h-[35px] px-4 border-0 bg-primary text-on-primary font-semibold text-[11px] font-mono tracking-wider cursor-pointer rounded-lg hover:bg-primary-active disabled:opacity-45 disabled:cursor-wait disabled:bg-[#3a3a1f] disabled:text-muted" onClick={() => void startResearch()} disabled={!markets || busy}><Zap size={15} /> {busy ? 'RUNNING…' : 'RUN RESEARCH'}</button></div>;
    if (view === 'backtest') return <div className="flex items-center justify-end gap-4 min-w-0 ml-auto pl-5 border-l border-hairline"><div className="flex items-center justify-end gap-4 min-w-0"><span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap"><BarChart3 size={13} className="text-muted-soft" /> SELECTED PAIR <b className="text-ink font-semibold">{selectedPair ? `${selectedPair.leader} → ${selectedPair.follower}` : '—'}</b></span></div><button className="inline-flex items-center justify-center gap-1.5 min-h-[35px] px-4 border-0 bg-primary text-on-primary font-semibold text-[11px] font-mono tracking-wider cursor-pointer rounded-lg hover:bg-primary-active disabled:opacity-45 disabled:cursor-wait disabled:bg-[#3a3a1f] disabled:text-muted" onClick={() => void executeBacktest()} disabled={!selectedPair || busy}>{busy ? 'RUNNING…' : 'RUN BACKTEST'}</button></div>;
    if (view === 'paper') { const account = paper?.account ?? null; return <div className="flex items-center justify-end gap-4 min-w-0 ml-auto pl-5 border-l border-hairline"><div className="flex items-center justify-end gap-4 min-w-0"><span className="inline-flex items-center gap-1.5 text-muted font-medium text-[10px] font-mono tracking-wider whitespace-nowrap"><Play size={13} className="text-muted-soft" /> SCHEDULER <b className="text-ink font-semibold">{paper?.schedulerEnabled ? 'ON' : 'OFF'}</b></span></div>{account ? <button className="inline-flex items-center justify-center gap-1.5 min-h-[35px] px-4 border-0 bg-primary text-on-primary font-semibold text-[11px] font-mono tracking-wider cursor-pointer rounded-lg hover:bg-primary-active disabled:opacity-45 disabled:cursor-wait disabled:bg-[#3a3a1f] disabled:text-muted" onClick={() => void handleEvaluatePaper()} disabled={busy}><Play size={15} /> {busy ? 'EVALUATING…' : 'RUN EVALUATION'}</button> : <label className="inline-flex items-center gap-1 px-2 border border-hairline bg-surface-card text-muted text-[11px] font-mono rounded-lg"><span>$</span><input type="number" min={1000} step={1000} value={paperCapital} onChange={(e) => setPaperCapital(Number(e.target.value))} className="w-20 border-0 outline-0 bg-transparent text-ink text-[11px] font-mono" /><button className="inline-flex items-center justify-center gap-1.5 min-h-[35px] px-4 border-0 bg-primary text-on-primary font-semibold text-[11px] font-mono tracking-wider cursor-pointer rounded-lg hover:bg-primary-active disabled:opacity-45 disabled:cursor-wait disabled:bg-[#3a3a1f] disabled:text-muted ml-1.5" onClick={() => void handleCreatePaperAccount(paperCapital)} disabled={busy}><Wallet size={15} /> CREATE ACCOUNT</button></label>}</div>; }
    return null;
  };

  const renderView = () => {
    if (view === 'markets') return <MarketsPage snapshot={markets} selected={selectedMarket?.symbol ?? null} onSelect={setSelectedMarket} onClearSelection={() => setSelectedMarket(null)} />;
    if (view === 'backtest') return <BacktestPage pair={selectedPair} result={backtest} config={backtestConfig} onConfigChange={setBacktestConfig} />;
    if (view === 'paper') return <PaperPage snapshot={paper} lastRun={lastPaperRun} busy={busy} onCreate={(cap) => void handleCreatePaperAccount(cap)} onEvaluate={() => void handleEvaluatePaper()} onClosePosition={(key) => void handleClosePaperPosition(key)} />;
    return <div className="p-2 min-[1120px]:flex-1 min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col min-[1120px]:overflow-hidden">
      <section className="flex items-center justify-between gap-5 mt-4 px-4 py-3 border border-hairline bg-surface-card rounded-lg min-[1120px]:mt-1 min-[1120px]:py-2.5 min-[1120px]:px-3.5 max-[820px]:flex-col max-[820px]:items-start">
        <div className="flex items-center gap-3.5 flex-wrap max-[820px]:flex-wrap"><span className="inline-flex items-center gap-1.5 text-primary font-medium text-[11px] font-mono tracking-[.15em]">SCAN SETTINGS</span><label className="inline-flex items-center gap-1.5 text-muted text-[11px] font-mono">LOOKBACK <input type="number" value={researchConfig.lookbackBars} min={240} max={2000} onChange={(e) => setResearchConfig({ ...researchConfig, lookbackBars: Number(e.target.value) })} className="w-14 px-1 py-1 border border-hairline outline-0 bg-surface-elevated text-ink text-[11px] font-mono rounded-md focus:border-primary/55" /></label><label className="inline-flex items-center gap-1.5 text-muted text-[11px] font-mono">MAX LAG <input type="number" value={researchConfig.maxLagBars} min={1} max={24} onChange={(e) => setResearchConfig({ ...researchConfig, maxLagBars: Number(e.target.value) })} className="w-14 px-1 py-1 border border-hairline outline-0 bg-surface-elevated text-ink text-[11px] font-mono rounded-md focus:border-primary/55" /> h</label><label className="inline-flex items-center gap-1.5 text-muted text-[11px] font-mono">FDR Q <input type="number" value={researchConfig.fdrQ} min={0.01} max={1} step={0.01} onChange={(e) => setResearchConfig({ ...researchConfig, fdrQ: Number(e.target.value) })} className="w-14 px-1 py-1 border border-hairline outline-0 bg-surface-elevated text-ink text-[11px] font-mono rounded-md focus:border-primary/55" /></label><label className="inline-flex items-center gap-1.5 text-muted text-[11px] font-mono">PERMUTATIONS <input type="number" value={researchConfig.permutations} min={0} max={1000} step={50} onChange={(e) => setResearchConfig({ ...researchConfig, permutations: Number(e.target.value) })} className="w-14 px-1 py-1 border border-hairline outline-0 bg-surface-elevated text-ink text-[11px] font-mono rounded-md focus:border-primary/55" /></label></div>
        <p className="m-0 text-muted-soft text-[11px] whitespace-nowrap max-[820px]:whitespace-normal">研究标的：成交额 Top 50（当前 <b className="text-primary font-medium">{markets?.eligibleCount ?? '—'}</b> 个） · return basis 会在 BTC 参与时自动切换 residual / raw。</p>
      </section>
      <section className="grid grid-cols-4 gap-2.5 pt-2.5 min-[1120px]:gap-2 min-[1120px]:pt-2 max-[520px]:grid-cols-2"><div className="flex flex-col gap-1 px-3.5 py-3 border border-hairline bg-surface-card rounded-lg min-[1120px]:px-3 min-[1120px]:py-2"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-[.09em]">HYPOTHESES TESTED</small><strong className="text-ink font-semibold text-xl font-mono min-[1120px]:text-[17px]">{research?.summary.hypothesisCount ?? '—'}</strong><span className="text-muted text-[11px]">ordered pairs × lag</span></div><div className="flex flex-col gap-1 px-3.5 py-3 border border-hairline bg-surface-card rounded-lg min-[1120px]:px-3 min-[1120px]:py-2"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-[.09em]">FDR PASSED</small><strong className="text-accent-emerald font-semibold text-xl font-mono min-[1120px]:text-[17px]">{research?.summary.fdrPassedCount ?? '—'}</strong><span className="text-muted text-[11px]">q ≤ {research?.config.fdrQ ?? researchConfig.fdrQ}</span></div><div className="flex flex-col gap-1 px-3.5 py-3 border border-hairline bg-surface-card rounded-lg min-[1120px]:px-3 min-[1120px]:py-2"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-[.09em]">CONFIRMED PAIRS</small><strong className="text-ink font-semibold text-xl font-mono min-[1120px]:text-[17px]">{research?.summary.pairCount ?? '—'}</strong><span className="text-muted text-[11px]">permutation p ≤ 0.05</span></div><div className="flex flex-col gap-1 px-3.5 py-3 border border-hairline bg-surface-card rounded-lg min-[1120px]:px-3 min-[1120px]:py-2"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-[.09em]">SURVIVOR BIAS</small><strong className="text-accent-amber font-semibold text-xl font-mono min-[1120px]:text-[17px]">{research ? 'ON' : '—'}</strong><span className="text-muted text-[11px]">Top 50 fixed in history</span></div></section>
      <div className="grid grid-cols-[minmax(0,1fr)_330px] gap-3 mt-2.5 min-[1120px]:flex-1 min-[1120px]:min-h-0 max-[1120px]:grid-cols-1 max-[820px]:grid-cols-1"><section className="mt-4 border border-hairline bg-surface-card rounded-xl min-[1120px]:mt-0 min-[1120px]:min-w-0 min-[1120px]:flex min-[1120px]:flex-col min-[1120px]:overflow-hidden"><div className="flex items-center justify-between gap-4 min-h-[67px] px-4 py-3.5 border-b border-hairline min-[1120px]:flex-none min-[1120px]:min-h-0 min-[1120px]:py-2.5 min-[1120px]:px-4"><div><span className="inline-flex items-center gap-1.5 text-primary font-medium text-[11px] font-mono tracking-[.15em]">PAIR RANKING</span><h2 className="mt-1.5 text-primary text-base font-bold min-[1120px]:mt-1 min-[1120px]:text-sm">Validated transmission</h2></div><span className="flex gap-3 text-muted-soft text-[11px] font-mono max-[820px]:flex-col max-[820px]:gap-1 max-[820px]:text-right">{research ? <>{`generated ${new Date(research.generatedAt).toLocaleTimeString()} · ${research.strategyVersion ?? 'strategy'} · ${research.featureEngineVersion ?? 'engine'} · ${research.trendConfigVersion ?? 'trend'} · ${research.datasetVersion ?? 'incomplete'} · cutoff ${research.dataCutoff ? new Date(research.dataCutoff).toISOString() : '—'} · cache ${research.cacheHit ? 'HIT' : 'MISS'}`}</> : 'run a scan to populate'}</span></div>{research && <PairRankingTable pairs={research.pairs} selected={selectedPair?.pairId ?? null} onSelect={setSelectedPair} onBacktest={openBacktest} />}</section><PairDetailPanel pair={selectedPair} onClose={() => setSelectedPair(null)} onBacktest={openBacktest} /></div>
    </div>;
  };

  return <div className="min-h-screen min-[1120px]:h-screen min-[1120px]:min-h-0"><Sidebar view={view} open={sidebarOpen} onChange={setView} onClose={() => setSidebarOpen(false)} onOpen={() => setSidebarOpen(true)} /><div className="min-h-screen ml-[52px] max-[820px]:ml-0 min-[1120px]:h-screen min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col"><Topbar title={PAGE_TITLES[view]}>{renderHeader()}</Topbar><div className="hidden max-[820px]:block h-0" /><div className="max-w-[1660px] mx-auto w-full min-[1120px]:flex-1 min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col">{error && <div className="flex items-center justify-between gap-3 mt-4 mx-8 px-3 py-2.5 border border-accent-rose/40 bg-accent-rose/9 text-[#f2a0a0] text-[11px] rounded-lg min-[1120px]:flex-none min-[1120px]:mx-6 min-[1120px]:mt-2.5"><span>{error}</span><button className="border-0 bg-transparent text-inherit cursor-pointer text-lg" onClick={() => setError(null)}>×</button></div>}{renderView()}</div></div></div>;
}
