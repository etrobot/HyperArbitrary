import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Play, RotateCcw, X, Zap } from 'lucide-react';
import type { OffHoursConfig, OffHoursOptimizationRequest, OffHoursOptimizationRunView, OffHoursOptimizationResult } from '../../../../shared/types';

interface Props {
  config: OffHoursConfig;
  days: number;
  run: OffHoursOptimizationRunView | null;
  result: OffHoursOptimizationResult | null;
  busy: boolean;
  disabled?: boolean;
  onStart: (request: OffHoursOptimizationRequest) => void;
  onCancel: () => void;
  onApply: (config: OffHoursConfig) => void;
}

const AXES: Array<{ key: keyof OffHoursConfig; label: string; detail: string }> = [
  { key: 'entryDeviation', label: '开仓偏离', detail: '触发门槛' },
  { key: 'exitDeviation', label: '平仓偏离', detail: '回归门槛' },
  { key: 'maxPositions', label: '最大持仓', detail: '截面 Top-N' },
  { key: 'grossNotionalPct', label: '组合毛敞口', detail: '账户预算' },
  { key: 'takeProfit', label: '止盈', detail: '净收益阈值' },
  { key: 'stopLoss', label: '止损', detail: '净亏损阈值' },
  { key: 'maxHoldBars', label: '最长持有', detail: '5m bars' },
  { key: 'hedgeStep', label: '对冲步长', detail: '动态对冲' },
  { key: 'hedgeFraction', label: '单次对冲', detail: '动态对冲' },
  { key: 'maxHedgeRatio', label: '对冲上限', detail: '动态对冲' },
];

const STAGES: Record<string, string> = {
  queued: '排队中', stock_backfill: '回补正股日 K', candle_backfill: '回补 HL 行情', preparing: '准备验证窗口', optimizing: '滚动参数搜索', stress_testing: '成本压力测试', completed: '已完成', failed: '失败', cancelled: '已取消',
};

function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${value.toFixed(2)}%`;
}

function statusClass(status: string): string {
  if (status === 'recommended') return 'text-accent-emerald';
  if (status === 'watch' || status === 'insufficient_data') return 'text-accent-amber';
  return 'text-accent-rose';
}

export function OffHoursOptimizationPanel({ config, days, run, result, busy, disabled = false, onStart, onCancel, onApply }: Props) {
  const defaultAxes = useMemo(() => AXES.map((axis) => axis.key), []);
  const [budget, setBudget] = useState<'quick' | 'standard' | 'deep'>('standard');
  const [enabledAxes, setEnabledAxes] = useState<Array<keyof OffHoursConfig>>(defaultAxes);
  const [costScenarios, setCostScenarios] = useState<number[]>([0, 2, 5]);
  useEffect(() => {
    if (!run) return;
    if (run.request.budget) setBudget(run.request.budget);
    if (run.request.axes) setEnabledAxes(run.request.axes as Array<keyof OffHoursConfig>);
    if (run.request.costScenariosBps?.length) setCostScenarios([...new Set(run.request.costScenariosBps)].sort((a, b) => a - b));
  }, [run?.id]);
  const toggleAxis = (key: keyof OffHoursConfig) => setEnabledAxes((current) => current.includes(key) ? current.filter((item) => item !== key) : [...current, key]);
  const toggleCost = (value: number) => setCostScenarios((current) => current.includes(value) ? current.filter((item) => item !== value) : [...current, value].sort((a, b) => a - b));
  const start = () => {
    const preset = budget === 'quick' ? { trials: 24, folds: 2 } : budget === 'deep' ? { trials: 140, folds: 4 } : { trials: 60, folds: 3 };
    onStart({ days, config, budget, folds: preset.folds, trials: preset.trials, costScenariosBps: costScenarios.length ? costScenarios : [0], axes: enabledAxes, seed: 7, backfill: true });
  };
  const active = busy && run && ['queued', 'running'].includes(run.status);
  return <section className="mt-2 border border-primary/25 bg-primary/5 rounded-xl overflow-hidden">
    <header className="flex items-center justify-between gap-3 px-4 py-3 border-b border-primary/15">
      <div className="flex items-center gap-2"><Zap size={14} className="text-primary" /><div><span className="eyebrow text-primary">PARAMETER OPTIMIZATION</span><h2 className="mt-1 text-ink font-semibold text-sm">休市策略参数优化</h2></div></div>
      <div className="flex items-center gap-2">
        {active ? <button className="subtle-button" onClick={onCancel}><X size={13} /> {STAGES[run?.stage ?? ''] ?? run?.stage} {Math.round((run?.progress ?? 0) * 100)}%</button> : <button className="primary-button" onClick={start} disabled={busy || disabled}><Play size={14} /> OPTIMIZE</button>}
      </div>
    </header>
    <div className="px-4 py-3 text-[11px] text-muted leading-relaxed">
      固定同一标的池和数据口径，按时间滚动验证搜索截面排名、组合敞口、止盈止损、最长持有与对冲参数；最后一段仅作独立测试，不参与选择。
    </div>
    <div className="px-4 pb-3 flex flex-wrap items-center gap-2">
      <label className="text-[10px] font-mono text-muted">预算 <select value={budget} onChange={(event) => setBudget(event.target.value as typeof budget)} className="ml-1 px-1.5 py-1 rounded border border-hairline bg-surface-card text-ink"><option value="quick">快速 · 24×2</option><option value="standard">标准 · 60×3</option><option value="deep">深度 · 140×4</option></select></label>
      <span className="text-[10px] font-mono text-muted">压力</span>
      {[0, 2, 5].map((value) => <button key={value} type="button" onClick={() => toggleCost(value)} className={`px-1.5 py-1 rounded border text-[10px] font-mono ${costScenarios.includes(value) ? 'border-primary text-primary bg-primary/10' : 'border-hairline text-muted'}`}>{value}bp</button>)}
    </div>
    <div className="px-4 pb-3 flex flex-wrap gap-1.5">
      {AXES.map((axis) => <button key={axis.key} type="button" onClick={() => toggleAxis(axis.key)} className={`px-2 py-1 rounded-md border text-[10px] font-mono ${enabledAxes.includes(axis.key) ? 'border-primary/40 bg-primary/10 text-primary' : 'border-hairline bg-surface-card text-muted-soft'}`} title={axis.detail}>{axis.label}</button>)}
    </div>
    {run && (run.status === 'queued' || run.status === 'running') && <div className="px-4 pb-3"><div className="h-1.5 rounded-full bg-surface-card overflow-hidden"><div className="h-full bg-primary transition-all" style={{ width: `${Math.round(run.progress * 100)}%` }} /></div><div className="mt-1 text-[10px] font-mono text-muted">{STAGES[run.stage] ?? run.stage} · {Math.round(run.progress * 100)}% · {run.request.trials ?? 60} trials × {run.request.folds ?? 3} folds</div></div>}
    {result && <div className="p-3 border-t border-primary/15 space-y-2">
      <div className="flex items-center justify-between gap-3"><span className={`inline-flex items-center gap-1.5 font-mono text-[11px] ${statusClass(result.recommendationStatus)}`}>{result.recommendationStatus === 'recommended' && <CheckCircle2 size={13} />}{result.recommendationStatus.toUpperCase()}</span><span className="text-[10px] font-mono text-muted">{result.trials.length} trials · seed {result.seed}</span></div>
      <div className="grid grid-cols-5 gap-2 max-[760px]:grid-cols-2">
        <div className="metric-card"><small>验证目标</small><strong>{result.bestValidation?.objective.toFixed(2) ?? '—'}</strong><span>综合稳健评分</span></div>
        <div className="metric-card"><small>验证收益</small><strong>{pct(result.bestValidation?.totalReturnPct)}</strong><span>滚动均值</span></div>
        <div className="metric-card"><small>验证回撤</small><strong>{pct(result.bestValidation?.maxDrawdownPct)}</strong><span>最差折</span></div>
        <div className="metric-card"><small>测试收益</small><strong>{pct(result.test?.totalReturnPct)}</strong><span>独立窗口 · 回撤 {pct(result.test?.maxDrawdownPct)}</span></div>
        <div className="metric-card"><small>交易数</small><strong>{result.bestValidation?.tradeCount ?? '—'}</strong><span>验证合计</span></div>
      </div>
      {result.bestConfig && <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg border border-accent-emerald/25 bg-accent-emerald/5"><div className="text-[10px] font-mono text-muted">推荐：Top {result.bestConfig.maxPositions} · 毛敞口 {(result.bestConfig.grossNotionalPct * 100).toFixed(0)}% · TP {(result.bestConfig.takeProfit * 100).toFixed(2)}% · SL {(result.bestConfig.stopLoss * 100).toFixed(2)}% · {result.bestConfig.maxHoldBars} bars</div><button className="inline-flex items-center gap-1 text-[10px] font-mono text-accent-emerald disabled:opacity-40" disabled={!['recommended', 'watch'].includes(result.recommendationStatus)} onClick={() => onApply(result.bestConfig!)}><RotateCcw size={12} /> 应用推荐</button></div>}
      {result.costStress.length > 0 && <div className="overflow-x-auto"><table className="data-table"><thead><tr><th className="align-left">成本压力</th><th>收益</th><th>Sharpe</th><th>回撤</th><th>交易</th></tr></thead><tbody>{result.costStress.map((row) => <tr key={row.slippageBps}><td className="align-left font-mono">{row.slippageBps} bps</td><td>{pct(row.totalReturnPct)}</td><td>{row.sharpe?.toFixed(2) ?? '—'}</td><td>{pct(row.maxDrawdownPct)}</td><td>{row.tradeCount}</td></tr>)}</tbody></table></div>}
      {result.sensitivity.length > 0 && <details className="rounded-lg border border-hairline bg-surface-soft p-2"><summary className="cursor-pointer text-[10px] font-mono text-muted">参数敏感度（验证目标邻域）</summary><div className="mt-2 overflow-x-auto"><table className="data-table"><thead><tr><th className="align-left">参数</th><th>邻域</th><th>最佳</th></tr></thead><tbody>{result.sensitivity.map((row) => <tr key={row.key}><td className="align-left font-mono">{String(row.key)}</td><td className="font-mono">{row.values.map((value) => Number.isInteger(value) ? value : value.toFixed(4)).join(' / ')}</td><td className="font-mono text-primary">{Number.isInteger(row.values[row.bestIndex]) ? row.values[row.bestIndex] : row.values[row.bestIndex]?.toFixed(4)}</td></tr>)}</tbody></table></div></details>}
      {result.warnings.length > 0 && <div className="text-[10px] text-accent-amber leading-relaxed">{result.warnings.map((warning, index) => <div key={index}>⚠ {warning}</div>)}</div>}
    </div>}
  </section>;
}
