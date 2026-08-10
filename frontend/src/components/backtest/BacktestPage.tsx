import { type ReactNode } from 'react';
import { AlertTriangle, BarChart3, CalendarRange, FlaskConical, Play, X } from 'lucide-react';
import type { MarketUniverseFallbackPolicy, MarketUniverseMode, PortfolioBacktestConfig, ResearchConfig, WalkForwardBacktestResult, WalkForwardRunView } from '../../../../shared/types';
import { BARS_PER_DAY, BARS_PER_HOUR, DEFAULT_LOOKBACK_BARS, DEFAULT_MAX_LAG_BARS } from '../../../../shared/constants';
import { BacktestCharts, BacktestMetricsSidebar } from './BacktestCharts';
import { BacktestControls } from './BacktestControls';
import { JointOptimizationWorkbench } from './JointOptimizationWorkbench';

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
  /** 联合参数优化视图（由 header tab 切换） */
  jointMode: boolean;
  onJointApply: (research: Partial<ResearchConfig>, backtest: PortfolioBacktestConfig) => void;
  onJointApplyAndWalkForward: (research: Partial<ResearchConfig>, backtest: PortfolioBacktestConfig) => void;
}

const RUN_STATUS_LABELS: Record<string, string> = {
  queued: '等待执行',
  running: '正在回测',
  completed: '回测完成',
  partial_failed: '部分完成',
  failed: '回测失败',
  cancelled: '已取消',
};

const MARKET_SOURCE_LABELS: Record<MarketUniverseMode, string> = {
  daily_candle_notional: '历史日线成交额估算',
  recorded_snapshot: '已记录市场快照',
  official_asset_ctx_archive: '官方历史归档',
  current_top50: '当前 Top 50（有幸存者偏差）',
};

interface SettingRowProps {
  label: string;
  code: string;
  unit?: string;
  children: ReactNode;
}

function SettingRow({ label, code, unit, children }: SettingRowProps) {
  return <label className="sidebar-setting-row">
    <span><b>{label}</b><small>{code}</small></span>
    <span className="sidebar-setting-control">{children}{unit && <i>{unit}</i>}</span>
  </label>;
}

function EmptyBacktestWorkspace({ busy, progress }: { busy: boolean; progress: number }) {
  return <div className="backtest-result-workspace">
    <BacktestMetricsSidebar result={null} />
    <section className="backtest-equity-panel">
      <header className="terminal-panel-head"><div><span className="eyebrow">EQUITY CURVE</span><h3>组合净值曲线</h3></div><span className="terminal-panel-meta">5 分钟 K 线</span></header>
      <div className="chart-empty h-full"><span className="text-primary font-mono text-xl">{busy ? `${Math.round(progress * 100)}%` : 'READY'}</span><strong className="text-ink font-medium text-sm">{busy ? '正在构建历史组合净值' : '配置右侧参数并开始回测'}</strong><span>曲线会固定显示在这里，不再把页面向下拉长。</span></div>
    </section>
    <section className="backtest-ledger-panel">
      <header className="terminal-panel-head"><div><span className="eyebrow">TRADE LEDGER</span><h3>交易记录</h3></div><span className="terminal-panel-meta">0 ROWS</span></header>
      <div className="backtest-ledger-scroll"><table className="data-table min-w-[760px]"><thead><tr><th className="align-left">配对</th><th>入场时间</th><th>出场时间</th><th>方向</th><th>退出原因</th><th>盈亏</th><th>收益率</th></tr></thead></table><div className="empty-state">完成回测后，逐笔交易会显示在下方表格。</div></div>
    </section>
  </div>;
}

export function BacktestPage(props: Props) {
  const { result, run, config, onConfigChange, busy } = props;
  const safeStartDate = /^\d{4}-\d{2}-\d{2}$/.test(props.startDate) ? props.startDate : '';
  const safeEndDate = /^\d{4}-\d{2}-\d{2}$/.test(props.endDate) ? props.endDate : '';
  const progress = run?.progress ?? 0;
  const lookbackDays = Number(((props.researchConfig.lookbackBars ?? DEFAULT_LOOKBACK_BARS) / BARS_PER_DAY).toFixed(1));
  const maxLagHours = Number(((props.researchConfig.maxLagBars ?? DEFAULT_MAX_LAG_BARS) / BARS_PER_HOUR).toFixed(1));
  const fdrPercent = Number(((props.researchConfig.fdrQ ?? 0.1) * 100).toFixed(1));
  const warningText = result?.warnings.join(' · ') ?? '';

  if (props.jointMode) {
    return <div className="backtest-page">
      <JointOptimizationWorkbench
        researchConfig={props.researchConfig}
        backtestConfig={config}
        marketUniverseMode={props.marketUniverseMode}
        fallbackPolicy={props.fallbackPolicy}
        startDate={props.startDate}
        endDate={props.endDate}
        onStartDateChange={props.onStartDateChange}
        onEndDateChange={props.onEndDateChange}
        onUniverseModeChange={props.onUniverseModeChange}
        onFallbackPolicyChange={props.onFallbackPolicyChange}
        onApply={props.onJointApply}
        onApplyAndWalkForward={props.onJointApplyAndWalkForward}
      />
    </div>;
  }

  return <div className="backtest-page">
    <div className="backtest-terminal-shell">
      <main className="backtest-center-column">
        <section className="backtest-statusbar">
          <span className={`backtest-status-dot ${busy ? 'running' : result ? 'completed' : ''}`} />
          <b>{run ? RUN_STATUS_LABELS[run.status] ?? run.status : '等待回测'}</b>
          {run && <span className="text-primary font-mono">{Math.round(progress * 100)}%</span>}
          {run?.readiness && <span>{run.readiness.symbols.filter((item) => item.enoughBars && item.fresh).length} 个市场就绪 · {run.excludedSymbols.length} 个排除</span>}
          {result && <>
            <span className="backtest-status-separator" />
            <span>{MARKET_SOURCE_LABELS[result.marketUniverseMode]}</span>
            <span>{result.dailySelectionStats.readyDays} / {result.dailySelectionStats.requestedDays} 个交易日可用</span>
            <span className={result.survivorBias ? 'text-accent-rose' : 'text-accent-emerald'}>{result.survivorBias ? '存在幸存者偏差' : '历史时点市场池'}</span>
          </>}
          {warningText && <span className="ml-auto inline-flex items-center gap-1 text-accent-amber truncate" title={warningText}><AlertTriangle size={12} /> {result?.warnings.length} 条提示</span>}
        </section>

        <div className="backtest-center-content">
          {result ? <BacktestCharts result={result} /> : <EmptyBacktestWorkspace busy={busy} progress={progress} />}
        </div>
      </main>

      <aside className="backtest-settings-sidebar">
        <div className="backtest-settings-scroll">
          <BacktestControls config={config} onChange={onConfigChange} />

          <section className="border-t border-hairline p-3.5">
            <div className="mb-3">
              <span className="eyebrow"><CalendarRange size={13} /> WALK-FORWARD</span>
              <h2 className="mt-1 text-ink font-semibold text-sm">回测范围与市场池</h2>
              <p className="mt-1.5 text-muted text-[10px] leading-relaxed">每日 UTC 00:00 只使用当时已经收盘的数据重新选取配对。</p>
            </div>

            <div className="sidebar-setting-table">
              <SettingRow label="开始日期" code="START DATE" unit="UTC"><input type="date" value={safeStartDate} onChange={(event) => props.onStartDateChange(event.target.value)} /></SettingRow>
              <SettingRow label="结束日期" code="END DATE" unit="UTC"><input type="date" value={safeEndDate} onChange={(event) => props.onEndDateChange(event.target.value)} /></SettingRow>
              <SettingRow label="每日入选配对" code="TOP K / DAY" unit="组 / 日"><input type="number" min={1} max={50} step={1} value={props.topPairsPerDay} onChange={(event) => props.onTopPairsChange(Math.round(Number(event.target.value)))} /></SettingRow>
              <SettingRow label="历史市场池" code="MARKET UNIVERSE"><select value={props.marketUniverseMode} onChange={(event) => props.onUniverseModeChange(event.target.value as MarketUniverseMode)}><option value="daily_candle_notional">历史日线成交额估算</option><option value="recorded_snapshot">已记录市场快照</option><option value="official_asset_ctx_archive">官方历史归档</option><option value="current_top50">当前 Top 50（有偏差）</option></select></SettingRow>
              <SettingRow label="数据缺失策略" code="FALLBACK POLICY"><select value={props.fallbackPolicy} onChange={(event) => props.onFallbackPolicyChange(event.target.value as MarketUniverseFallbackPolicy)}><option value="strict">严格：缺失即跳过</option><option value="best_available">尽可能降级并提示</option></select></SettingRow>
            </div>
          </section>

          <details className="border-t border-hairline group">
            <summary className="flex items-center gap-2 px-3.5 py-3 cursor-pointer text-ink text-[11px] font-medium list-none"><FlaskConical size={13} className="text-primary" /> 研究参数（高级）<span className="ml-auto text-muted-soft font-mono group-open:rotate-90 transition-transform">›</span></summary>
            <div className="px-3.5 pb-3.5">
              <div className="sidebar-setting-table">
                <SettingRow label="研究回看窗口" code="LOOKBACK" unit="天"><input type="number" min={3} max={104} step={1} value={lookbackDays} onChange={(event) => props.onResearchConfigChange({ ...props.researchConfig, lookbackBars: Math.round(Number(event.target.value) * BARS_PER_DAY) })} /></SettingRow>
                <SettingRow label="最大领先时长" code="MAX LAG" unit="小时"><input type="number" min={0.1} max={24} step={0.5} value={maxLagHours} onChange={(event) => props.onResearchConfigChange({ ...props.researchConfig, maxLagBars: Math.max(1, Math.round(Number(event.target.value) * BARS_PER_HOUR)) })} /></SettingRow>
                <SettingRow label="FDR 显著性上限" code="FDR Q" unit="%"><input type="number" min={1} max={100} step={1} value={fdrPercent} onChange={(event) => props.onResearchConfigChange({ ...props.researchConfig, fdrQ: Number(event.target.value) / 100 })} /></SettingRow>
              </div>
              <p className="mt-2 text-muted-soft text-[10px] leading-relaxed">界面已换算成人类可读单位；后端仍按 5 分钟 bar 精确执行。</p>
            </div>
          </details>

          {result && result.trades.length === 0 && <DiagnosticFunnel result={result} />}
        </div>

        <footer className="backtest-settings-actions">
          <button className="primary-button wide" onClick={props.onStart} disabled={busy}><Play size={14} /> {busy ? `运行中 ${Math.round(progress * 100)}%` : '开始历史组合回测'}</button>
          {busy && <button className="subtle-button wide mt-2 justify-center" onClick={props.onCancel}><X size={13} /> 取消本次回测</button>}
          <span>5m BAR · NEXT-BAR EXECUTION · SHARED EQUITY</span>
        </footer>
      </aside>
    </div>
  </div>;
}

const SKIP_REASON_LABELS: Record<string, string> = {
  insufficient_history: '历史数据不足',
  no_signal: '无冲击信号',
  trend_filter: '趋势过滤',
  cost_floor: '成本门槛',
  max_positions: '持仓上限',
  symbol_exposure: '标的敞口',
  insufficient_cash: '资金不足',
  missing_price: '价格缺失',
  gross_notional: '总名义超限',
  selection_changed: '选池变更',
  time_gap: '时间缺口',
};

function DiagnosticFunnel({ result }: { result: WalkForwardBacktestResult }) {
  const hasFunnel = (result.selectedPairCount ?? 0) > 0
    || (result.signalEvaluatedCount ?? 0) > 0
    || (result.signalTriggeredCount ?? 0) > 0
    || Object.keys(result.skipReasons).length > 0;

  return <details className="border-t border-hairline group" open>
    <summary className="flex items-center gap-2 px-3.5 py-3 cursor-pointer text-ink text-[11px] font-medium list-none">
      <AlertTriangle size={13} className="text-accent-amber" /> 回测诊断（无成交）
      <span className="ml-auto text-muted-soft font-mono group-open:rotate-90 transition-transform">›</span>
    </summary>
    <div className="px-3.5 pb-3.5 space-y-3">
      {/* 警告 */}
      {result.warnings.length > 0 && <div className="diagnostic-warnings">
        <span className="diagnostic-warnings-title"><AlertTriangle size={12} /> 回测提示</span>
        <ul>{result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      </div>}

      {/* 每日选池状态 */}
      <div className="diagnostic-section">
        <span className="diagnostic-section-title"><CalendarRange size={12} /> 每日选池状态</span>
        <div className="diagnostic-grid">
          <div className="diagnostic-item"><small>请求决策日</small><strong>{result.dailySelectionStats.requestedDays}</strong></div>
          <div className="diagnostic-item"><small>可交易</small><strong className="text-accent-emerald">{result.dailySelectionStats.readyDays}</strong></div>
          <div className="diagnostic-item"><small>无候选</small><strong className="text-muted">{result.dailySelectionStats.emptyDays}</strong></div>
          <div className="diagnostic-item"><small>数据缺失</small><strong className="text-accent-rose">{result.dailySelectionStats.unavailableDays}</strong></div>
          <div className="diagnostic-item"><small>研究失败</small><strong className="text-accent-rose">{result.dailySelectionStats.failedDays}</strong></div>
          <div className="diagnostic-item"><small>涉及配对</small><strong>{result.dailySelectionStats.uniquePairs}</strong></div>
        </div>
      </div>

      {/* 信号漏斗 */}
      {hasFunnel && <div className="diagnostic-section">
        <span className="diagnostic-section-title"><BarChart3 size={12} /> 信号漏斗</span>
        <div className="diagnostic-funnel">
          <div className="funnel-step"><span className="funnel-label">研究入选配对</span><span className="funnel-value">{result.selectedPairCount ?? 0}</span></div>
          <div className="funnel-arrow">↓</div>
          <div className="funnel-step"><span className="funnel-label">信号评估次数</span><span className="funnel-value">{result.signalEvaluatedCount ?? 0}</span></div>
          <div className="funnel-arrow">↓</div>
          <div className="funnel-step"><span className="funnel-label">信号触发</span><span className="funnel-value">{result.signalTriggeredCount ?? 0}</span></div>
          <div className="funnel-arrow">↓</div>
          <div className="funnel-step"><span className="funnel-label">最终成交</span><span className="funnel-value">{result.trades.length}</span></div>
        </div>
      </div>}

      {/* 跳过原因 */}
      {Object.keys(result.skipReasons).length > 0 && <div className="diagnostic-section">
        <span className="diagnostic-section-title">跳过原因</span>
        <div className="diagnostic-grid">
          {Object.entries(result.skipReasons).map(([reason, count]) => <div className="diagnostic-item" key={reason}><small>{SKIP_REASON_LABELS[reason] ?? reason}</small><strong>{count}</strong></div>)}
        </div>
      </div>}

      {/* 具体漏斗计数 */}
      <div className="diagnostic-section">
        <span className="diagnostic-section-title">详细跳过计数</span>
        <div className="diagnostic-grid">
          {result.skippedNoShock !== undefined && <div className="diagnostic-item"><small>无冲击</small><strong>{result.skippedNoShock}</strong></div>}
          {result.skippedResponseCompleted !== undefined && <div className="diagnostic-item"><small>已持仓</small><strong>{result.skippedResponseCompleted}</strong></div>}
          {result.skippedCostFloor !== undefined && <div className="diagnostic-item"><small>成本门槛</small><strong>{result.skippedCostFloor}</strong></div>}
          {result.skippedPositionLimit !== undefined && <div className="diagnostic-item"><small>持仓上限</small><strong>{result.skippedPositionLimit}</strong></div>}
          {result.skippedSymbolExposure !== undefined && <div className="diagnostic-item"><small>标的敞口</small><strong>{result.skippedSymbolExposure}</strong></div>}
          {result.skippedInsufficientMargin !== undefined && <div className="diagnostic-item"><small>资金不足</small><strong>{result.skippedInsufficientMargin}</strong></div>}
        </div>
      </div>
    </div>
  </details>;
}
