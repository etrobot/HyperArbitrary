import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Coins, Gauge, Layers3, Wallet } from 'lucide-react';
import type { PaperAccount, PaperEquityPoint, PaperMetrics } from '../../../../shared/types';
import { money, number, percent, time, tone } from '../../lib/format';

interface Props { account: PaperAccount; metrics: PaperMetrics; equity: PaperEquityPoint[]; }

export function AccountSummary({ account, metrics, equity }: Props) {
  const chartData = equity.map((point) => ({
    ...point,
    label: new Date(point.barTimestamp).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit' }),
    returnPct: account.initialCapital > 0 ? (point.equity / account.initialCapital - 1) * 100 : 0,
  }));
  const marginLevel = metrics.marginLevel;
  const marginTone = marginLevel === null ? '' : marginLevel < account.config.maintenanceMarginRatio * 1.2 ? 'text-accent-rose' : '';
  return <>
    <section className="grid grid-cols-2 gap-2 mt-2 max-[520px]:grid-cols-1 min-[1120px]:mt-1.5 min-[1120px]:grid-cols-4 min-[1120px]:gap-1.5">
      <article className="flex items-start gap-2.5 px-3 py-2.5 border border-accent-emerald/20 bg-gradient-to-br from-accent-emerald/6 to-surface-card/50 rounded-lg"><span className="grid size-8 place-items-center border border-accent-emerald/20 bg-accent-emerald/8 text-accent-emerald rounded-lg shrink-0"><Wallet size={17} /></span><div className="min-w-0 flex flex-col gap-0.5"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">ACCOUNT EQUITY</small><strong className="text-ink font-semibold text-base font-mono">{money(metrics.equity, 2, true)}</strong><span className={`text-muted text-[11px] font-mono ${tone(metrics.totalReturnPct)}`}>{percent(metrics.totalReturnPct, 2, true)} vs {money(account.initialCapital, 0, true)}</span></div></article>
      <article className="flex items-start gap-2.5 px-3 py-2.5 border border-hairline bg-surface-card rounded-lg"><span className="grid size-8 place-items-center border border-accent-emerald/20 bg-accent-emerald/8 text-accent-emerald rounded-lg shrink-0"><Coins size={17} /></span><div className="min-w-0 flex flex-col gap-0.5"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">FREE CASH</small><strong className="text-ink font-semibold text-base font-mono">{money(metrics.cash, 2, true)}</strong><span className="text-muted text-[11px] font-mono">margin {money(metrics.marginUsed, 2, true)}</span></div></article>
      <article className="flex items-start gap-2.5 px-3 py-2.5 border border-hairline bg-surface-card rounded-lg"><span className="grid size-8 place-items-center border border-accent-amber/20 bg-accent-amber/8 text-accent-amber rounded-lg shrink-0"><Layers3 size={17} /></span><div className="min-w-0 flex flex-col gap-0.5"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">UNREALIZED / REALIZED</small><strong className={`font-semibold text-base font-mono ${tone(metrics.unrealizedPnl)}`}>{money(metrics.unrealizedPnl)}</strong><span className={`text-muted text-[11px] font-mono ${tone(metrics.realizedPnl)}`}>realized {money(metrics.realizedPnl)}</span></div></article>
      <article className="flex items-start gap-2.5 px-3 py-2.5 border border-hairline bg-surface-card rounded-lg"><span className="grid size-8 place-items-center border border-hairline bg-surface-elevated text-muted rounded-lg shrink-0"><Gauge size={17} /></span><div className="min-w-0 flex flex-col gap-0.5"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">MARGIN LEVEL</small><strong className={`font-semibold text-base font-mono ${marginTone}`}>{marginLevel === null ? '—' : `${number(marginLevel, 2)}x`}</strong><span className="text-muted text-[11px] font-mono">maintenance {number(account.config.maintenanceMarginRatio, 2)}x · {metrics.openPositions} open</span></div></article>
    </section>
    <section className="grid grid-cols-3 gap-px mt-1.5 border border-hairline bg-hairline rounded-lg overflow-hidden min-[1120px]:grid-cols-6">
      <div className="flex flex-col gap-0.5 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">GROSS NOTIONAL</small><strong className="text-ink font-semibold text-xs font-mono">{money(metrics.grossNotional, 2, true)}</strong></div>
      <div className="flex flex-col gap-0.5 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">FEES PAID</small><strong className="text-ink font-semibold text-xs font-mono">{money(metrics.feesPaid)}</strong></div>
      <div className="flex flex-col gap-0.5 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">FUNDING</small><strong className={`font-semibold text-xs font-mono ${tone(metrics.fundingPaid)}`}>{money(metrics.fundingPaid)}</strong></div>
      <div className="flex flex-col gap-0.5 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">SLIPPAGE</small><strong className="text-ink font-semibold text-xs font-mono">{money(metrics.slippagePaid)}</strong></div>
      <div className="flex flex-col gap-0.5 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">CLOSED TRADES</small><strong className="text-ink font-semibold text-xs font-mono">{metrics.closedTradeCount}</strong></div>
      <div className="flex flex-col gap-0.5 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">WIN RATE</small><strong className="text-ink font-semibold text-xs font-mono">{metrics.winRate === null ? '—' : percent(metrics.winRate * 100, 0)}</strong></div>
    </section>
    <div className="chart-panel">
      <div className="chart-title"><div><span className="eyebrow">EQUITY CURVE</span><h3 className="mt-0.5 text-ink font-semibold text-sm">模拟账户权益</h3></div><span className="text-muted text-[11px] font-mono">{chartData.length ? `${time(chartData[0]?.barTimestamp)} — ${time(chartData.at(-1)?.barTimestamp)}` : 'waiting for the first 15m snapshot'}</span></div>
      {chartData.length > 1
        ? <ResponsiveContainer width="100%" height={230}><AreaChart data={chartData} margin={{ top: 12, right: 18, left: 0, bottom: 0 }}><defs><linearGradient id="paperEquityFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#44e3ae" stopOpacity={.28} /><stop offset="100%" stopColor="#44e3ae" stopOpacity={0} /></linearGradient></defs><CartesianGrid stroke="#1b2b26" vertical={false} /><XAxis dataKey="label" tick={{ fill: '#6d7c76', fontSize: 10 }} axisLine={false} tickLine={false} minTickGap={28} /><YAxis tick={{ fill: '#6d7c76', fontSize: 10 }} axisLine={false} tickLine={false} domain={['auto', 'auto']} tickFormatter={(v) => `$${(v / 1000).toFixed(1)}k`} /><Tooltip content={<EquityTooltip />} /><Area type="monotone" dataKey="equity" stroke="#44e3ae" strokeWidth={2} fill="url(#paperEquityFill)" /></AreaChart></ResponsiveContainer>
        : <div className="chart-empty">每 15 分钟评估会写入一个权益点，至少两个点才能绘制曲线。</div>}
    </div>
  </>;
}

function EquityTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload: { label: string; equity: number; returnPct: number; openPositions: number } }> }) {
  if (!active || !payload?.length) return null;
  const point = payload[0]?.payload;
  if (!point) return null;
  return <div className="chart-tooltip"><strong>{point.label}</strong><span>Equity <b>{money(point.equity)}</b></span><span>Return <b>{percent(point.returnPct, 2, true)}</b></span><span>Open <b>{point.openPositions}</b></span></div>;
}
