import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import type {
  JointFoldMetric,
  JointOptimizationResult,
  ResearchCandidateResult,
  ResearchConfig,
  SensitivityAxis,
} from '../../../../shared/types';

interface Props {
  result: JointOptimizationResult;
}

const STATUS_META: Record<string, { label: string; className: string }> = {
  recommended: { label: '推荐', className: 'bg-accent-emerald/15 text-accent-emerald border-accent-emerald/40' },
  watch: { label: '关注', className: 'bg-accent-amber/15 text-accent-amber border-accent-amber/40' },
  not_recommended: { label: '不推荐', className: 'bg-accent-rose/15 text-accent-rose border-accent-rose/40' },
  insufficient_data: { label: '数据不足', className: 'bg-accent-amber/15 text-accent-amber border-accent-amber/40' },
  failed: { label: '失败', className: 'bg-accent-rose/15 text-accent-rose border-accent-rose/40' },
};

function Metric({ label, value }: { label: string; value: string }) {
  return <article><small>{label}</small><strong>{value}</strong></article>;
}

export function OptimizationResults({ result }: Props) {
  const status = STATUS_META[result.recommendationStatus] ?? STATUS_META.failed!;
  const trials = [...result.trials].sort((a, b) => b.validation.objective - a.validation.objective).slice(0, 10);
  const researchDiff = result.bestResearchConfig ? diffResearch(result.bestResearchConfig) : [];
  const backtestDiff = result.bestBacktestConfig ? Object.entries(result.bestBacktestConfig).filter(([, v]) => typeof v === 'number') : [];

  return <div className="p-4 space-y-4 overflow-y-auto">
    <section className="flex items-center gap-3">
      <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-mono ${status.className}`}>
        {result.recommendationStatus === 'recommended' ? <CheckCircle2 size={12} /> : result.recommendationStatus === 'failed' ? <XCircle size={12} /> : <Info size={12} />}
        {status.label}
      </span>
      <span className="text-[10px] font-mono text-muted">JOINT · seed {result.seed} · {new Date(result.completedAt).toLocaleString()}</span>
    </section>

    {(result.recommendationStatus === 'watch' || result.recommendationStatus === 'insufficient_data') && <div className="flex items-start gap-2 rounded-lg border border-accent-amber/40 bg-accent-amber/10 p-3 text-[11px] text-accent-amber"><AlertTriangle size={14} className="mt-0.5 shrink-0" /><ul className="list-disc pl-4 space-y-1">{result.warnings.map((w, i) => <li key={i}>{w}</li>)}{result.eliminatedReasons.filter((r) => !result.warnings.includes(r)).map((r, i) => <li key={`e${i}`}>{r}</li>)}</ul></div>}
    {result.recommendationStatus === 'not_recommended' || result.recommendationStatus === 'failed' ? <div className="flex items-start gap-2 rounded-lg border border-accent-rose/40 bg-accent-rose/10 p-3 text-[11px] text-accent-rose"><XCircle size={14} className="mt-0.5 shrink-0" /><ul className="list-disc pl-4 space-y-1">{result.eliminatedReasons.map((r, i) => <li key={i}>{r}</li>)}{result.warnings.map((w, i) => <li key={`w${i}`}>{w}</li>)}</ul></div> : null}

    <section className="border border-hairline bg-surface-card rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-hairline"><span className="eyebrow">RECOMMENDED PARAMETERS</span><h2 className="mt-1 text-ink font-semibold text-sm">最优研究 + 交易参数</h2></header>
      <div className="p-4">
        {result.bestResearchConfig ? <div className="mb-3"><div className="text-[10px] font-mono text-muted mb-1.5">研究配置（候选 #{result.bestResearchCandidateIndex}）</div><div className="flex flex-wrap gap-1.5">{researchDiff.map(([k, v]) => <code key={k} className="rounded border border-hairline bg-surface px-1.5 py-0.5 text-[10px] font-mono text-ink">{k}=<b>{v}</b></code>)}</div></div> : <div className="text-[11px] text-muted">没有通过硬约束的候选，未输出推荐参数。</div>}
        {result.bestBacktestConfig && <div><div className="text-[10px] font-mono text-muted mb-1.5">交易配置</div><div className="flex flex-wrap gap-1.5">{backtestDiff.slice(0, 12).map(([k, v]) => <code key={k} className="rounded border border-hairline bg-surface px-1.5 py-0.5 text-[10px] font-mono text-ink">{k}=<b>{typeof v === 'number' ? v.toFixed(3) : String(v)}</b></code>)}</div></div>}
      </div>
    </section>

    <section className="border border-hairline bg-surface-card rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-hairline"><span className="eyebrow">SAMPLE ISOLATION</span><h2 className="mt-1 text-ink font-semibold text-sm">验证 vs 最终测试窗</h2></header>
      <div className="grid grid-cols-2 gap-px bg-hairline">
        <div className="bg-surface-card p-3"><div className="text-[10px] font-mono text-muted mb-2">滚动验证（参与选择）</div><div className="grid grid-cols-2 gap-2"><Metric label="目标" value={result.bestValidation?.objective.toFixed(3) ?? '—'} /><Metric label="收益" value={`${result.bestValidation?.totalReturnPct.toFixed(2) ?? '—'}%`} /><Metric label="Sharpe" value={result.bestValidation?.sharpe?.toFixed(2) ?? '—'} /><Metric label="交易数" value={String(result.bestValidation?.tradeCount ?? '—')} /></div></div>
        <div className="bg-surface-card p-3"><div className="text-[10px] font-mono text-muted mb-2">独立测试窗（不参与选择）</div><div className="grid grid-cols-2 gap-2"><Metric label="收益" value={`${result.test?.totalReturnPct.toFixed(2) ?? '—'}%`} /><Metric label="Sharpe" value={result.test?.sharpe?.toFixed(2) ?? '—'} /><Metric label="回撤" value={`${result.test?.maxDrawdownPct.toFixed(2) ?? '—'}%`} /><Metric label="交易数" value={String(result.test?.tradeCount ?? '—')} /></div></div>
      </div>
    </section>

    {result.costScenarios.length > 0 && <section className="border border-hairline bg-surface-card rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-hairline"><span className="eyebrow">COST PRESSURE</span><h2 className="mt-1 text-ink font-semibold text-sm">0 / 2 / 5 bps 滑点压力</h2></header>
      <div className="overflow-x-auto"><table className="data-table"><thead><tr><th className="align-left">滑点</th><th>收益</th><th>Sharpe</th><th>回撤</th><th>交易</th><th>成本/毛利</th></tr></thead><tbody>{result.costScenarios.map((c) => <tr key={c.slippageBps}><td className="align-left font-mono">{c.slippageBps} bps</td><td>{c.totalReturnPct.toFixed(2)}%</td><td>{c.sharpe?.toFixed(2) ?? '—'}</td><td>{c.maxDrawdownPct.toFixed(2)}%</td><td>{c.tradeCount}</td><td>{c.costShareOfGrossPnl === null ? '—' : `${(c.costShareOfGrossPnl * 100).toFixed(1)}%`}</td></tr>)}</tbody></table></div>
    </section>}

    {result.folds.length > 0 && <section className="border border-hairline bg-surface-card rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-hairline"><span className="eyebrow">FOLDS</span><h2 className="mt-1 text-ink font-semibold text-sm">逐折验证</h2></header>
      <div className="overflow-x-auto"><table className="data-table"><thead><tr><th>折</th><th>目标</th><th>收益</th><th>Sharpe</th><th>回撤</th><th>交易</th></tr></thead><tbody>{result.folds.map((f) => <FoldRow key={f.foldIndex} fold={f} />)}</tbody></table></div>
    </section>}

    {trials.length > 0 && <section className="border border-hairline bg-surface-card rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-hairline"><span className="eyebrow">TOP TRIALS</span><h2 className="mt-1 text-ink font-semibold text-sm">按稳健目标排序</h2></header>
      <div className="overflow-x-auto"><table className="data-table"><thead><tr><th>候选</th><th>目标</th><th>收益</th><th>回撤</th><th>交易</th></tr></thead><tbody>{trials.map((t) => <tr key={t.index}><td className="font-mono">#{t.researchCandidateIndex}</td><td>{t.validation.objective.toFixed(3)}</td><td>{t.validation.totalReturnPct.toFixed(2)}%</td><td>{t.validation.maxDrawdownPct.toFixed(2)}%</td><td>{t.validation.tradeCount}</td></tr>)}</tbody></table></div>
    </section>}

    {result.researchCandidates.length > 0 && <section className="border border-hairline bg-surface-card rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-hairline"><span className="eyebrow">RESEARCH CANDIDATES</span><h2 className="mt-1 text-ink font-semibold text-sm">研究候选与淘汰原因</h2></header>
      <div className="overflow-x-auto"><table className="data-table"><thead><tr><th>#</th><th>状态</th><th>廉价分</th><th>稳健分</th><th>配对</th><th>淘汰原因</th></tr></thead><tbody>{result.researchCandidates.map((c) => <CandidateRow key={c.index} candidate={c} />)}</tbody></table></div>
    </section>}

    {result.sensitivity.axes.length > 0 && <section className="border border-hairline bg-surface-card rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-hairline"><span className="eyebrow">SENSITIVITY</span><h2 className="mt-1 text-ink font-semibold text-sm">单轴敏感度</h2></header>
      <div className="overflow-x-auto"><table className="data-table"><thead><tr><th className="align-left">轴</th><th>敏感</th><th>推荐区间</th></tr></thead><tbody>{result.sensitivity.axes.map((axis) => <SensitivityRow key={axis.key} axis={axis} />)}</tbody></table></div>
    </section>}
  </div>;
}

function FoldRow({ fold }: { fold: JointFoldMetric }) {
  return <tr><td className="font-mono">F{fold.foldIndex}</td><td>{fold.objective.toFixed(3)}</td><td>{fold.totalReturnPct.toFixed(2)}%</td><td>{fold.sharpe?.toFixed(2) ?? '—'}</td><td>{fold.maxDrawdownPct.toFixed(2)}%</td><td>{fold.tradeCount}</td></tr>;
}

function CandidateRow({ candidate }: { candidate: ResearchCandidateResult }) {
  const statusClass = candidate.status === 'optimized' ? 'text-accent-emerald' : candidate.status === 'screened_out' ? 'text-muted' : 'text-accent-rose';
  return <tr><td className="font-mono">#{candidate.index}</td><td className={statusClass}>{candidate.status}</td><td>{candidate.cheapScore?.toFixed(3) ?? '—'}</td><td>{candidate.robustScore?.toFixed(3) ?? '—'}</td><td>{candidate.selectedPairCount}</td><td className="text-muted text-[10px]">{candidate.eliminationReason ?? ''}</td></tr>;
}

function SensitivityRow({ axis }: { axis: SensitivityAxis }) {
  return <tr><td className="align-left font-mono">{axis.key}</td><td>{axis.isSensitive ? <span className="text-accent-amber">敏感</span> : <span className="text-accent-emerald">平台</span>}</td><td className="font-mono">{axis.recommendedMin?.toFixed(3)} … {axis.recommendedMax?.toFixed(3)}</td></tr>;
}

function diffResearch(config: ResearchConfig): Array<[string, string]> {
  return Object.entries(config).map(([k, v]) => [k, typeof v === 'number' ? v.toFixed(4) : String(v)]);
}
