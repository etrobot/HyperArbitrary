import type { MarketUniverseFallbackPolicy, MarketUniverseMode, PortfolioBacktestConfig, ResearchConfig, WalkForwardBacktestResult, WalkForwardRunView } from '../../../../shared/types';
import { BARS_PER_DAY, BARS_PER_HOUR, DEFAULT_LOOKBACK_BARS, DEFAULT_MAX_LAG_BARS } from '../../../../shared/constants';
import { BacktestCharts } from './BacktestCharts';
import { BacktestControls } from './BacktestControls';

interface Props {
  result: WalkForwardBacktestResult | null;
  run: WalkForwardRunView | null;
  config: PortfolioBacktestConfig;
  researchConfig: Partial<ResearchConfig>;
  onConfigChange: (config: PortfolioBacktestConfig) => void;
  onResearchConfigChange: (config: Partial<ResearchConfig>) => void;
  startDate: string;
  endDate: string;
  topPairsPerDay: number;
  marketUniverseMode: MarketUniverseMode;
  fallbackPolicy: MarketUniverseFallbackPolicy;
  onStart: () => void;
  onCancel: () => void;
  onStartDateChange: (value: string) => void;
  onEndDateChange: (value: string) => void;
  onTopPairsChange: (value: number) => void;
  onUniverseModeChange: (value: MarketUniverseMode) => void;
  onFallbackPolicyChange: (value: MarketUniverseFallbackPolicy) => void;
  busy: boolean;
}

const statusTone: Record<string, string> = {
  ready: 'text-accent-emerald', degraded: 'text-accent-amber', empty: 'text-muted', unavailable: 'text-accent-rose', failed: 'text-accent-rose',
};

export function BacktestPage(props: Props) {
  const { result, run, config, onConfigChange, busy } = props;
  const safeStartDate = /^\d{4}-\d{2}-\d{2}$/.test(props.startDate) ? props.startDate : '';
  const safeEndDate = /^\d{4}-\d{2}-\d{2}$/.test(props.endDate) ? props.endDate : '';
  return <div className="p-2 min-[1120px]:flex-1 min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col min-[1120px]:overflow-hidden">
    <div className="grid grid-cols-[280px_minmax(0,1fr)] gap-3 mt-3 min-[1120px]:mt-2 min-[1120px]:flex-1 min-[1120px]:min-h-0 max-[820px]:grid-cols-1">
      <div className="min-[1120px]:overflow-y-auto">
        <BacktestControls config={config} onChange={onConfigChange} />
        <section className="mt-3 border border-primary/25 bg-surface-card rounded-xl p-4">
          <div className="eyebrow">DAILY WALK-FORWARD</div>
          <p className="mt-2 text-muted text-[11px] leading-relaxed">每个 UTC 日仅使用当时已收盘的数据重新研究并选择 Top K；配对从决策后的第一根可交易 5m bar 开始生效。</p>
          <div className="grid grid-cols-2 gap-2.5 mt-3">
            <label className="text-muted-soft text-[11px] font-mono">START UTC<input type="date" value={safeStartDate} onChange={(event) => props.onStartDateChange(event.target.value)} className="w-full mt-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono py-1.5 px-2 rounded-md" /></label>
            <label className="text-muted-soft text-[11px] font-mono">END UTC<input type="date" value={safeEndDate} onChange={(event) => props.onEndDateChange(event.target.value)} className="w-full mt-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono py-1.5 px-2 rounded-md" /></label>
            <label className="text-muted-soft text-[11px] font-mono">TOP K / DAY<input type="number" min={1} max={50} value={props.topPairsPerDay} onChange={(event) => props.onTopPairsChange(Number(event.target.value))} className="w-full mt-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono py-1.5 px-2 rounded-md" /></label>
            <label className="text-muted-soft text-[11px] font-mono">MARKET POOL<select value={props.marketUniverseMode} onChange={(event) => props.onUniverseModeChange(event.target.value as MarketUniverseMode)} className="w-full mt-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono py-1.5 px-2 rounded-md"><option value="candle_notional_24h">CANDLE ESTIMATE</option><option value="recorded_snapshot">RECORDED SNAPSHOT</option><option value="official_asset_ctx_archive">HISTORICAL ARCHIVE</option><option value="current_top50">CURRENT TOP 50 (BIAS)</option></select></label>
            <label className="text-muted-soft text-[11px] font-mono">MISSING SOURCE<select value={props.fallbackPolicy} onChange={(event) => props.onFallbackPolicyChange(event.target.value as MarketUniverseFallbackPolicy)} className="w-full mt-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono py-1.5 px-2 rounded-md"><option value="strict">STRICT / MARK UNAVAILABLE</option><option value="best_available">BEST AVAILABLE / WARN</option></select></label>
            <div className="col-span-2 pt-2 border-t border-hairline text-primary text-[10px] font-mono tracking-wider">RESEARCH AS-OF CONFIG</div>
            <label className="text-muted-soft text-[11px] font-mono">LOOKBACK BARS<input type="number" min={60 * BARS_PER_HOUR} max={2500 * BARS_PER_HOUR} value={props.researchConfig.lookbackBars ?? DEFAULT_LOOKBACK_BARS} onChange={(event) => props.onResearchConfigChange({ ...props.researchConfig, lookbackBars: Number(event.target.value) })} className="w-full mt-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono py-1.5 px-2 rounded-md" /></label>
            <label className="text-muted-soft text-[11px] font-mono">MAX LAG BARS<input type="number" min={1} max={BARS_PER_DAY} value={props.researchConfig.maxLagBars ?? DEFAULT_MAX_LAG_BARS} onChange={(event) => props.onResearchConfigChange({ ...props.researchConfig, maxLagBars: Number(event.target.value) })} className="w-full mt-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono py-1.5 px-2 rounded-md" /></label>
            <label className="text-muted-soft text-[11px] font-mono">FDR Q<input type="number" min={0.01} max={1} step={0.01} value={props.researchConfig.fdrQ ?? 0.1} onChange={(event) => props.onResearchConfigChange({ ...props.researchConfig, fdrQ: Number(event.target.value) })} className="w-full mt-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono py-1.5 px-2 rounded-md" /></label>
          </div>
          <button className="primary-button wide mt-3" onClick={props.onStart} disabled={busy}>{busy ? `RUNNING ${Math.round((run?.progress ?? 0) * 100)}%` : 'START WALK-FORWARD'}</button>
          {busy && <button className="subtle-button wide mt-2" onClick={props.onCancel}>CANCEL RUN</button>}
        </section>
      </div>
      <div className="min-w-0 min-h-0 overflow-y-auto max-[820px]:mt-2">
        {run && <section className="mb-2 border border-primary/25 bg-primary/5 rounded-xl px-4 py-3">
          <div className="flex items-center justify-between gap-3 text-[11px] font-mono">
            <span className="text-primary">RUN STATUS · {run.status.toUpperCase()}</span>
            <b className="text-ink">{Math.round(run.progress * 100)}%</b>
          </div>
          {run.readiness && <div className="mt-1 text-muted text-[10px] font-mono">{run.readiness.symbols.filter((item) => item.enoughBars && item.fresh).length} READY · {run.excludedSymbols.length} EXCLUDED · required {run.readiness.requiredBars} bars</div>}
          {run.error && <div className="mt-1 text-accent-rose text-[11px]">{run.error}</div>}
        </section>}
        {!result && <div className="flex flex-col items-center justify-center gap-2 py-20 text-muted text-center border border-hairline bg-surface-card rounded-xl"><span className="text-muted-soft font-mono text-2xl font-light">WF</span><strong className="text-ink font-medium text-sm">配置历史动态回测</strong><p className="max-w-[360px] text-[11px] leading-relaxed">不需要先选择当前配对。系统会在每个 UTC 交易日重建市场池、运行 as-of 研究，并只允许当日有效候选开新仓。</p></div>}
        {result && <>
          <div className="flex flex-wrap gap-2 mb-2 text-[10px] font-mono text-muted"><span className="px-2 py-1 border border-hairline rounded">SOURCE {result.marketUniverseMode}</span><span className="px-2 py-1 border border-hairline rounded">FALLBACK {result.fallbackPolicy}</span><span className="px-2 py-1 border border-hairline rounded">CUTOFF {result.dataCutoff ? new Date(result.dataCutoff).toISOString() : '—'}</span><span className={`px-2 py-1 border border-hairline rounded ${result.survivorBias ? 'text-accent-rose' : 'text-accent-emerald'}`}>{result.survivorBias ? 'SURVIVOR BIAS' : 'AS-OF UNIVERSE'}</span></div>
          {result.warnings.length > 0 && <div className="mb-2 px-3 py-2 border border-accent-amber/30 bg-accent-amber/6 text-accent-amber text-[11px] leading-relaxed rounded-lg">{result.warnings.join(' · ')}</div>}
          <section className="grid grid-cols-6 gap-2.5 mb-2.5 max-[700px]:grid-cols-2"><div className="metric-card"><small>RETURN</small><strong>{result.metrics.totalReturnPct.toFixed(2)}%</strong><span>final {result.metrics.finalCapital.toFixed(0)}</span></div><div className="metric-card"><small>TRADES</small><strong>{result.metrics.tradeCount}</strong><span>dynamic pool</span></div><div className="metric-card"><small>READY DAYS</small><strong>{result.dailySelectionStats.readyDays}</strong><span>of {result.dailySelectionStats.requestedDays}</span></div><div className="metric-card"><small>EMPTY DAYS</small><strong>{result.dailySelectionStats.emptyDays}</strong><span>no scorable pair</span></div><div className="metric-card"><small>UNAVAILABLE</small><strong>{result.dailySelectionStats.unavailableDays}</strong><span>data gap</span></div><div className="metric-card"><small>TURNOVER</small><strong>{(result.dailySelectionStats.turnover * 100).toFixed(1)}%</strong><span>rank pool</span></div></section>
          <BacktestCharts result={result} />
          <section className="mt-2.5 border border-hairline bg-surface-card rounded-xl overflow-x-auto"><div className="px-4 py-3 border-b border-hairline text-primary text-[11px] font-mono tracking-[.15em]">DAILY SELECTION SCHEDULE</div><table className="data-table min-w-[900px]"><thead><tr><th className="align-left">UTC DECISION</th><th>POOL</th><th>READY / EXCLUDED</th><th>RANKED PAIRS</th><th className="align-left">TOP PAIRS</th><th className="align-left">SOURCE AUDIT</th></tr></thead><tbody>{result.selections.map((selection) => { const universe = result.universes.find((item) => item.decisionTime === selection.decisionTime); return <tr key={selection.decisionTime}><td className="align-left font-mono">{new Date(selection.decisionTime).toISOString().slice(0, 10)}</td><td className={statusTone[selection.status] ?? 'text-muted'}>{selection.status}</td><td>{selection.readySymbolCount ?? '—'} / {selection.excludedSymbolCount ?? '—'}</td><td>{selection.pairs.length}</td><td className="align-left font-mono">{selection.pairs.map((pair) => `${pair.rank}. ${pair.pairKey}`).join(' · ') || '—'}</td><td className="align-left text-[10px] font-mono">{universe ? `${universe.actualSource ?? '—'} · ${universe.status}${universe.estimated ? ' · estimated' : ''}` : '—'}</td></tr>; })}</tbody></table></section>
          <section className="mt-2.5 p-3 border border-hairline bg-surface-card rounded-lg text-[11px] font-mono text-muted">交易归因已写入每笔 trade：selectionId、decisionTime、rank、researchRunId。跨日同一 pairKey 的 runtime 参数在入场时锁定，掉榜只停止新开仓。</section>
        </>}
      </div>
    </div>
  </div>;
}
