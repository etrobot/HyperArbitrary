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
  const marginTone = marginLevel === null ? '' : marginLevel < account.config.maintenanceMarginRatio * 1.2 ? 'negative' : '';
  return <>
    <section className="metric-grid">
      <article className="metric-card green-card"><span className="metric-icon"><Wallet size={17} /></span><div><small>ACCOUNT EQUITY</small><strong>{money(metrics.equity, 2, true)}</strong><span className={tone(metrics.totalReturnPct)}>{percent(metrics.totalReturnPct, 2, true)} vs {money(account.initialCapital, 0, true)}</span></div></article>
      <article className="metric-card"><span className="metric-icon green"><Coins size={17} /></span><div><small>FREE CASH</small><strong>{money(metrics.cash, 2, true)}</strong><span>margin {money(metrics.marginUsed, 2, true)}</span></div></article>
      <article className="metric-card"><span className="metric-icon amber"><Layers3 size={17} /></span><div><small>UNREALIZED / REALIZED</small><strong className={tone(metrics.unrealizedPnl)}>{money(metrics.unrealizedPnl)}</strong><span className={tone(metrics.realizedPnl)}>realized {money(metrics.realizedPnl)}</span></div></article>
      <article className="metric-card"><span className="metric-icon"><Gauge size={17} /></span><div><small>MARGIN LEVEL</small><strong className={marginTone}>{marginLevel === null ? '—' : `${number(marginLevel, 2)}x`}</strong><span>maintenance {number(account.config.maintenanceMarginRatio, 2)}x · {metrics.openPositions} open</span></div></article>
    </section>
    <section className="paper-cost-band">
      <div><small>GROSS NOTIONAL</small><strong>{money(metrics.grossNotional, 2, true)}</strong></div>
      <div><small>FEES PAID</small><strong>{money(metrics.feesPaid)}</strong></div>
      <div><small>FUNDING</small><strong className={tone(metrics.fundingPaid)}>{money(metrics.fundingPaid)}</strong></div>
      <div><small>SLIPPAGE</small><strong>{money(metrics.slippagePaid)}</strong></div>
      <div><small>CLOSED TRADES</small><strong>{metrics.closedTradeCount}</strong></div>
      <div><small>WIN RATE</small><strong>{metrics.winRate === null ? '—' : percent(metrics.winRate * 100, 0)}</strong></div>
    </section>
    <div className="chart-panel">
      <div className="chart-title"><div><span className="eyebrow">EQUITY CURVE</span><h3>模拟账户权益</h3></div><span>{chartData.length ? `${time(chartData[0]?.barTimestamp)} — ${time(chartData.at(-1)?.barTimestamp)}` : 'waiting for the first hourly snapshot'}</span></div>
      {chartData.length > 1
        ? <ResponsiveContainer width="100%" height={230}><AreaChart data={chartData} margin={{ top: 12, right: 18, left: 0, bottom: 0 }}><defs><linearGradient id="paperEquityFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#44e3ae" stopOpacity={.28} /><stop offset="100%" stopColor="#44e3ae" stopOpacity={0} /></linearGradient></defs><CartesianGrid stroke="#1b2b26" vertical={false} /><XAxis dataKey="label" tick={{ fill: '#6d7c76', fontSize: 10 }} axisLine={false} tickLine={false} minTickGap={28} /><YAxis tick={{ fill: '#6d7c76', fontSize: 10 }} axisLine={false} tickLine={false} domain={['auto', 'auto']} tickFormatter={(v) => `$${(v / 1000).toFixed(1)}k`} /><Tooltip content={<EquityTooltip />} /><Area type="monotone" dataKey="equity" stroke="#44e3ae" strokeWidth={2} fill="url(#paperEquityFill)" /></AreaChart></ResponsiveContainer>
        : <div className="chart-empty">每小时评估会写入一个权益点，至少两个点才能绘制曲线。</div>}
    </div>
  </>;
}

function EquityTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload: { label: string; equity: number; returnPct: number; openPositions: number } }> }) {
  if (!active || !payload?.length) return null;
  const point = payload[0]?.payload;
  if (!point) return null;
  return <div className="chart-tooltip"><strong>{point.label}</strong><span>Equity <b>{money(point.equity)}</b></span><span>Return <b>{percent(point.returnPct, 2, true)}</b></span><span>Open <b>{point.openPositions}</b></span></div>;
}
