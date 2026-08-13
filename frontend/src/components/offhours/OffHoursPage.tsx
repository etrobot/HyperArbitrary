import { useMemo, useState } from 'react';
import { AlertTriangle, ListChecks, Rows3 } from 'lucide-react';
import type {
  OffHoursConfig,
  OffHoursResult,
  OffHoursRunView,
  OffHoursStrategyMetrics,
  OffHoursSymbolInfo,
  OffHoursOptimizationRequest,
  OffHoursOptimizationResult,
  OffHoursOptimizationRunView,
} from '../../../../shared/types';
import { money, number } from '../../lib/format';
import { OffHoursControls } from './OffHoursControls';
import { EquityChart, GapScatterChart, SessionPathChart } from './OffHoursCharts';
import { SessionStatsTable, SymbolSummaryTable } from './SessionStatsTable';
import { OffHoursTradeLog } from './OffHoursTradeLog';
import { OffHoursOptimizationPanel } from './OffHoursOptimizationPanel';

interface Props {
  catalog: OffHoursSymbolInfo[];
  result: OffHoursResult | null;
  run: OffHoursRunView | null;
  config: OffHoursConfig;
  days: number;
  busy: boolean;
  onConfigChange: (config: OffHoursConfig) => void;
  onDaysChange: (days: number) => void;
  onRun: () => void;
  onCancel: () => void;
  optimizationRun: OffHoursOptimizationRunView | null;
  optimizationResult: OffHoursOptimizationResult | null;
  optimizationBusy: boolean;
  onStartOptimization: (request: OffHoursOptimizationRequest) => void;
  onCancelOptimization: () => void;
  onApplyOptimization: (config: OffHoursConfig) => void;
}

const STAGE_LABELS: Record<string, string> = {
  queued: '排队中',
  stock_backfill: '回补正股日 K',
  candle_backfill: '回补 HL 行情',
  analysis: '计算偏离与回测',
  completed: '已完成',
};

type LedgerTab = 'sessions' | 'trades';

function pnlTone(value: number): string {
  return value > 0 ? 'text-accent-emerald' : value < 0 ? 'text-accent-rose' : 'text-ink';
}

function MetricsRow({ label, metrics, initialCapital }: {
  label: string;
  metrics: OffHoursStrategyMetrics;
  initialCapital: number;
}) {
  return <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[11px] font-mono text-muted">
    <span className="text-muted-soft tracking-[.09em] w-16 shrink-0">{label}</span>
    <span>净盈亏 <b className={pnlTone(metrics.totalPnl)}>{money(metrics.totalPnl)}</b></span>
    <span>收益率 <b className={pnlTone(metrics.totalReturnPct)}>{number(metrics.totalReturnPct)}%</b></span>
    <span>回撤 <b className="text-ink">{number(metrics.maxDrawdownPct)}%</b></span>
    <span>Sharpe <b className="text-ink">{number(metrics.sharpe)}</b></span>
    <span>交易 <b className="text-ink">{metrics.tradeCount}</b></span>
    <span>胜率 <b className="text-ink">{metrics.winRate === null ? '—' : `${(metrics.winRate * 100).toFixed(0)}%`}</b></span>
    <span>退出 <b className="text-ink">TP {metrics.takeProfitExitCount} · SL {metrics.stopLossExitCount} · 超时 {metrics.maxHoldExitCount}</b></span>
    <span>毛利 <b className="text-ink">{number(metrics.grossPnl)}</b></span>
    <span>成本 <b className="text-ink">{number(metrics.fees + metrics.slippage + metrics.funding)}</b></span>
    <span className="text-muted-soft">本金 {money(initialCapital, 0, true)}</span>
  </div>;
}

export function OffHoursPage(props: Props) {
  const { catalog, result, run, busy } = props;
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>('sessions');

  const focusSymbol = result?.symbols.some((item) => item.symbol === selectedSymbol)
    ? selectedSymbol
    : result?.symbols[0]?.symbol ?? null;

  const sessionRows = useMemo(
    () => (result?.sessions ?? []).filter((session) => session.symbol === focusSymbol),
    [result, focusSymbol],
  );
  const focusSession = useMemo(() => {
    const match = sessionRows.find((session) => `${session.symbol}|${session.sessionDate}` === selectedSession);
    return match ?? sessionRows.find((session) => session.status === 'ok') ?? sessionRows[0] ?? null;
  }, [sessionRows, selectedSession]);

  const tradeRows = useMemo(
    () => (result?.trades ?? []).filter((trade) => !focusSymbol || trade.symbol === focusSymbol),
    [result, focusSymbol],
  );

  const stage = run && (run.status === 'queued' || run.status === 'running')
    ? STAGE_LABELS[run.stage] ?? run.stage
    : null;

  return <div className="p-2 min-[1120px]:flex-1 min-[1120px]:min-h-0 min-[1120px]:overflow-y-auto">
    <OffHoursControls
      catalog={catalog}
      config={props.config}
      days={props.days}
      busy={busy}
      disabled={props.optimizationBusy}
      stage={stage}
      progress={run?.progress ?? 0}
      onConfigChange={props.onConfigChange}
      onDaysChange={props.onDaysChange}
      onRun={props.onRun}
    onCancel={props.onCancel}
    />

    <OffHoursOptimizationPanel
      config={props.config}
      days={props.days}
      run={props.optimizationRun}
      result={props.optimizationResult}
      busy={props.optimizationBusy}
      disabled={props.busy}
      onStart={props.onStartOptimization}
      onCancel={props.onCancelOptimization}
      onApply={props.onApplyOptimization}
    />

    {run?.error && <div className="flex items-start gap-2 mt-2 px-3 py-2.5 border border-accent-rose/40 bg-accent-rose/9 text-[#f2a0a0] text-[11px] rounded-lg">
      <AlertTriangle size={14} className="shrink-0 mt-0.5" /><span>{run.error}</span>
    </div>}
    {props.optimizationRun?.error && <div className="flex items-start gap-2 mt-2 px-3 py-2.5 border border-accent-amber/40 bg-accent-amber/8 text-accent-amber text-[11px] rounded-lg">
      <AlertTriangle size={14} className="shrink-0 mt-0.5" /><span>参数优化：{props.optimizationRun.error}</span>
    </div>}

    {!result ? <section className="empty-state mt-6">
      <span className="text-muted-soft font-mono text-2xl font-light">05</span>
      <strong className="text-ink font-medium text-sm">还没有休市偏离结果</strong>
      <p className="max-w-[460px]">
        点 RUN ANALYSIS 对全部 {catalog.length || 31} 个固定标的执行任务。任务会先回补正股日 K 与 Hyperliquid 5m 行情，
        再按美东交易日历切出休市段，逐段统计偏离路径与波动率，并回测核心仓 + 动态对冲的双向策略。
      </p>
    </section> : <>
      {result.warnings.length > 0 && <section className="mt-2 px-3 py-2 border border-accent-amber/35 bg-accent-amber/8 rounded-lg text-accent-amber text-[11px] leading-relaxed">
        {result.warnings.map((warning, index) => <div key={index} className="flex items-start gap-2">
          <AlertTriangle size={13} className="shrink-0 mt-0.5" /><span>{warning}</span>
        </div>)}
      </section>}

      <section className="grid grid-cols-5 gap-2.5 mt-2 max-[900px]:grid-cols-2">
        <div className="metric-card"><small>休市段</small><strong>{result.equity.length}</strong><span>{result.tradingDates.length} 个交易日 · {result.config.windowStartEt} → 次交易日 {result.config.windowEndEt} ET</span></div>
        <div className="metric-card"><small>可用段占比</small><strong>{result.sessions.length ? `${Math.round(result.sessions.filter((s) => s.status === 'ok').length / result.sessions.length * 100)}%` : '—'}</strong><span>{result.sessions.filter((s) => s.status === 'ok').length}/{result.sessions.length} 段通过护栏</span></div>
        <div className="metric-card"><small>触发开仓的段</small><strong>{result.sessions.filter((s) => s.triggered).length}</strong><span>阈值 ±{(result.config.entryDeviation * 100).toFixed(2)}%</span></div>
        <div className="metric-card"><small>净盈亏</small><strong className={pnlTone(result.portfolio.totalPnl)}>{money(result.portfolio.totalPnl, 0)}</strong><span>无对冲 {money(result.noHedgePortfolio.totalPnl, 0)}</span></div>
        <div className="metric-card"><small>成本合计</small><strong>{money(result.portfolio.fees + result.portfolio.slippage + result.portfolio.funding, 0)}</strong><span>费 {number(result.portfolio.fees, 0)} · 滑点 {number(result.portfolio.slippage, 0)} · 资金费 {number(result.portfolio.funding, 0)}</span></div>
      </section>

      <section className="mt-2 px-3.5 py-2.5 border border-hairline bg-surface-soft rounded-lg flex flex-col gap-1.5">
        <MetricsRow label="含对冲" metrics={result.portfolio} initialCapital={result.config.initialCapital} />
        <MetricsRow label="无对冲" metrics={result.noHedgePortfolio} initialCapital={result.config.initialCapital} />
        <div className="text-muted-soft text-[10px] font-mono">
          截面 Top {result.config.maxPositions} · 峰值持仓 {result.portfolioDiagnostics.maxConcurrentPositions} · 预留毛敞口 {money(result.portfolioDiagnostics.maxReservedGrossNotional, 0)} / {money(result.portfolioDiagnostics.grossNotionalLimit, 0)} ·
          {' '}止盈/止损 {(result.config.takeProfit * 100).toFixed(2)}%/{(result.config.stopLoss * 100).toFixed(2)}% · 最长 {result.config.maxHoldBars} bars<br />
          数据版本 {result.datasetVersion ?? '—'} · 策略 {result.strategyVersion} · 完成于 {result.completedAt}
        </div>
      </section>

      <section className="grid grid-cols-3 gap-2.5 mt-2 max-[1120px]:grid-cols-1">
        <EquityChart result={result} />
        <GapScatterChart sessions={result.sessions} />
        <SessionPathChart session={focusSession} config={result.config} />
      </section>

      <section className="mt-2 border border-hairline bg-surface-card rounded-xl overflow-hidden">
        <div className="flex items-center justify-between gap-4 px-4 py-2.5 border-b border-hairline">
          <div><span className="eyebrow">SYMBOL SUMMARY</span><h2 className="mt-1 text-ink font-semibold text-sm">逐标的偏离与策略表现</h2></div>
          <span className="text-muted-soft text-[11px] font-mono">点击一行切换下方的逐段明细</span>
        </div>
        <SymbolSummaryTable rows={result.symbols} selected={focusSymbol} onSelect={(symbol) => { setSelectedSymbol(symbol); setSelectedSession(null); }} />
      </section>

      <section className="mt-2 mb-2 border border-hairline bg-surface-card rounded-xl overflow-hidden">
        <div className="flex items-center justify-between gap-4 px-4 py-2.5 border-b border-hairline">
          <div className="segmented" role="tablist" aria-label="明细">
            <button role="tab" aria-selected={ledgerTab === 'sessions'} className={ledgerTab === 'sessions' ? 'selected' : ''} onClick={() => setLedgerTab('sessions')}><Rows3 size={12} /> 逐段统计 <b>{sessionRows.length}</b></button>
            <button role="tab" aria-selected={ledgerTab === 'trades'} className={ledgerTab === 'trades' ? 'selected' : ''} onClick={() => setLedgerTab('trades')}><ListChecks size={12} /> 成交明细 <b>{tradeRows.length}</b></button>
          </div>
          <span className="text-muted-soft text-[11px] font-mono">{focusSymbol ?? '—'}</span>
        </div>
        {ledgerTab === 'sessions'
          ? <SessionStatsTable rows={sessionRows} selected={focusSession ? `${focusSession.symbol}|${focusSession.sessionDate}` : null} onSelect={setSelectedSession} />
          : <OffHoursTradeLog trades={tradeRows} />}
      </section>
    </>}
  </div>;
}
