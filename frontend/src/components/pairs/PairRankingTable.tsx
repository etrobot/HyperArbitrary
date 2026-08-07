import { ArrowDown, ChevronRight, CircleHelp } from 'lucide-react';
import type { PairResearchResult, PipelineRankingRow } from '../../../../shared/types';
import { lagDuration, number, percent, tone } from '../../lib/format';

interface Props {
  pairs: PairResearchResult[];
  ranking?: PipelineRankingRow[] | null;
  selected: string | null;
  onSelect: (pair: PairResearchResult) => void;
  onInspect: (pair: PairResearchResult) => void;
}

export function PairRankingTable({ pairs, ranking, selected, onSelect, onInspect }: Props) {
  const byId = new Map((ranking ?? []).map((row) => [row.pairId, row]));
  const hasBacktest = ranking !== null && ranking !== undefined;
  return <div className="overflow-x-auto">
    <table className="data-table min-w-[1320px]">
      <thead><tr><th className="align-left">#</th><th className="align-left">LEAD → LAG PAIR</th><th>RELATION</th><th>LAG</th><th>LAG EDGE</th><th>VALIDATION</th><th>FDR Q</th><th>STATUS</th><th>RESEARCH SCORE</th>{hasBacktest && <><th>DIAGNOSTIC</th><th>RETURN</th><th>SHARPE</th><th>DRAWDOWN</th><th>WIN RATE</th><th>TRADES</th><th>COSTS</th></>}<th /></tr></thead>
      <tbody>{pairs.map((pair, index) => {
        const row = byId.get(pair.pairId);
        return <tr key={pair.pairId} className={`cursor-pointer transition-colors duration-150 hover:bg-primary/4 ${selected === pair.pairId ? 'bg-primary/4 shadow-[inset_2px_0_var(--color-primary)]' : ''}`} onClick={() => onSelect(pair)}>
          <td className="align-left text-muted-soft font-mono">{String(row?.rank ?? index + 1).padStart(2, '0')}</td>
          <td className="align-left"><div className="pair-name"><strong className="text-ink">{pair.leader}</strong><ArrowDown size={14} className="text-muted-soft" /><strong className="text-ink">{pair.follower}</strong><small className="text-muted-soft text-[11px]">raw returns</small></div></td>
          <td><span className={`inline-flex items-center px-1.5 py-0.5 border text-[11px] font-mono tracking-wider rounded ${pair.relationSign < 0 ? 'border-accent-rose/30 text-accent-rose bg-accent-rose/8' : 'border-accent-emerald/30 text-accent-emerald bg-accent-emerald/8'}`}>{pair.relationSign > 0 ? 'POSITIVE' : 'INVERSE'}</span></td>
          <td className="mono" title={`离散峰值 ${pair.lagBars} 根 15m bar`}>{lagDuration(pair.lagEstimateBars ?? pair.lagBars)}</td><td className={`mono ${tone(pair.lagEdge)}`}>{percent(pair.lagEdge * 100, 1, true)}</td><td className="mono">{percent(pair.validationDirectionalAccuracy * 100, 0)}</td><td className="mono muted-number">{number(pair.fdrQValue, 3)}</td>
          <td><span className={`inline-flex items-center px-1.5 py-0.5 border text-[10px] font-mono tracking-wider rounded ${pair.validationStatus === 'validated' ? 'border-accent-emerald/30 text-accent-emerald bg-accent-emerald/8' : pair.validationStatus === 'provisional' ? 'border-primary/30 text-primary bg-primary/8' : 'border-hairline text-muted'}`}>{pair.validationStatus === 'validated' ? 'VALIDATED' : pair.validationStatus === 'provisional' ? 'PROVISIONAL' : 'SCORED'}</span></td>
          <td><span className={`inline-flex items-center px-1.5 py-0.5 border text-[11px] font-mono rounded ${pair.score >= 60 ? 'border-accent-emerald/30 text-accent-emerald bg-accent-emerald/8' : 'border-hairline text-muted'}`}>{number(pair.score, 1)}</span></td>
          {hasBacktest && <><td className="mono text-[10px]">{row?.backtestStatus ?? 'skipped'}{row?.error ? <small className="block max-w-[170px] text-accent-rose truncate" title={row.error}>{row.error}</small> : null}</td><td className="mono">{row?.totalReturnPct == null ? '—' : percent(row.totalReturnPct, 2)}</td><td className="mono">{row?.sharpe == null ? '—' : number(row.sharpe, 2)}</td><td className="mono">{row?.maxDrawdownPct == null ? '—' : percent(row.maxDrawdownPct, 2)}</td><td className="mono">{row?.winRate == null ? '—' : percent(row.winRate * 100, 1)}</td><td className="mono">{row?.tradeCount ?? '—'}</td><td className="mono">{row?.totalCosts == null ? '—' : number(row.totalCosts, 2)}</td></>}
          <td><div className="flex items-center gap-1.5"><button className="text-button" onClick={(event) => { event.stopPropagation(); onInspect(pair); }}>INSPECT</button><ChevronRight size={15} className="text-muted-soft" /></div></td>
        </tr>;
      })}</tbody>
    </table>
    {pairs.length === 0 && <div className="empty-state"><CircleHelp size={19} /><span>没有可评分配对。请检查共同 K 线覆盖与 pair axis 诊断。</span></div>}
  </div>;
}
