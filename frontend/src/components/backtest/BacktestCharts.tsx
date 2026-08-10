import { useState } from 'react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { CalendarDays, ListChecks } from 'lucide-react';
import { BAR_MINUTES } from '../../../../shared/constants';
import type { WalkForwardBacktestResult } from '../../../../shared/types';
import { money, percent, time } from '../../lib/format';

interface Props { result: WalkForwardBacktestResult; }
type LedgerTab = 'trades' | 'selections';

const EXIT_REASON_LABELS = {
  take_profit: '止盈',
  stop_loss: '止损',
  timeout: '到期平仓',
  end_of_data: '数据结束',
} as const;

const SELECTION_STATUS_LABELS = {
  ready: '可交易',
  empty: '无候选',
  unavailable: '数据缺失',
  failed: '研究失败',
} as const;

const SELECTION_STATUS_TONES = {
  ready: 'text-accent-emerald',
  empty: 'text-muted',
  unavailable: 'text-accent-rose',
  failed: 'text-accent-rose',
} as const;

const MARKET_SOURCE_LABELS = {
  daily_candle_notional: '历史日线估算',
  recorded_snapshot: '已记录快照',
  official_asset_ctx_archive: '官方历史归档',
  current_top50: '当前 Top 50',
} as const;

function pnlTone(value: number): string {
  return value > 0 ? 'text-accent-emerald' : value < 0 ? 'text-accent-rose' : 'text-muted';
}

function heldTime(bars: number): string {
  const minutes = Math.max(0, Math.round(bars * BAR_MINUTES));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours} 小时 ${remainder} 分` : `${hours} 小时`;
}

function axisMoney(value: number): string {
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (absolute >= 1_000) return `$${(value / 1_000).toFixed(0)}K`;
  return `$${value.toFixed(0)}`;
}

export function BacktestCharts({ result }: Props) {
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>('trades');
  const chartData = result.equity.map((point) => ({
    ...point,
    axisLabel: new Date(point.timestamp).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }),
    tooltipLabel: new Date(point.timestamp).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
    returnPct: (point.equity / result.metrics.initialCapital - 1) * 100,
  }));
  const universes = new Map(result.universes.map((item) => [item.decisionTime, item]));

  return <div className="backtest-result-workspace">
    <BacktestMetricsSidebar result={result} />

    <section className="backtest-equity-panel">
      <header className="terminal-panel-head">
        <div><span className="eyebrow">EQUITY CURVE</span><h3>组合净值曲线</h3></div>
        <span className="terminal-panel-meta">{chartData.length ? `${time(chartData[0]?.timestamp)} — ${time(chartData.at(-1)?.timestamp)}` : '暂无净值数据'}</span>
      </header>
      <div className="backtest-equity-chart">
        {chartData.length > 1 ? <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={chartData} margin={{ top: 14, right: 18, left: 4, bottom: 0 }}>
            <defs><linearGradient id="equityFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#44e3ae" stopOpacity={0.28} /><stop offset="100%" stopColor="#44e3ae" stopOpacity={0} /></linearGradient></defs>
            <CartesianGrid stroke="#1b2b26" vertical={false} />
            <XAxis dataKey="axisLabel" tick={{ fill: '#6d7c76', fontSize: 10 }} axisLine={false} tickLine={false} minTickGap={34} />
            <YAxis tick={{ fill: '#6d7c76', fontSize: 10 }} axisLine={false} tickLine={false} width={56} domain={['auto', 'auto']} tickFormatter={axisMoney} />
            <Tooltip content={<ChartTooltip />} />
            <Area type="monotone" dataKey="equity" stroke="#44e3ae" strokeWidth={2} fill="url(#equityFill)" isAnimationActive={false} />
          </AreaChart>
        </ResponsiveContainer> : <div className="chart-empty h-full">回测数据不足以绘制净值曲线。</div>}
      </div>
    </section>

    <section className="backtest-ledger-panel">
      <header className="terminal-panel-head">
        <div className="segmented" role="tablist" aria-label="回测明细">
          <button className={ledgerTab === 'trades' ? 'selected' : ''} onClick={() => setLedgerTab('trades')} role="tab" aria-selected={ledgerTab === 'trades'}><ListChecks size={12} /> 交易记录 <b>{result.trades.length}</b></button>
          <button className={ledgerTab === 'selections' ? 'selected' : ''} onClick={() => setLedgerTab('selections')} role="tab" aria-selected={ledgerTab === 'selections'}><CalendarDays size={12} /> 每日选池 <b>{result.selections.length}</b></button>
        </div>
        <span className="terminal-panel-meta">{ledgerTab === 'trades' ? 'TRADE LEDGER' : 'DAILY SELECTION AUDIT'}</span>
      </header>

      <div className="backtest-ledger-scroll">
        {ledgerTab === 'trades' ? <>
          <table className="data-table min-w-[980px]">
            <thead><tr><th className="align-left">配对</th><th>入场时间</th><th>出场时间</th><th>方向</th><th>退出原因</th><th>名义金额</th><th>持仓</th><th>费用</th><th>盈亏</th><th>收益率</th></tr></thead>
            <tbody>{result.trades.map((trade, index) => <tr key={`${trade.pairId}-${trade.entryTimestamp}-${index}`}>
              <td className="align-left"><strong className="text-ink font-medium font-mono">{trade.leader} → {trade.follower}</strong></td>
              <td className="mono">{time(trade.entryTimestamp)}</td>
              <td className="mono">{time(trade.exitTimestamp)}</td>
              <td><span className={`type-badge ${trade.side === 'long_follower' ? '' : 'hip3'}`}>{trade.side === 'long_follower' ? '做多滞后腿' : '做空滞后腿'}</span></td>
              <td className="text-muted">{EXIT_REASON_LABELS[trade.exitReason]}</td>
              <td className="mono">{money(trade.entryNotional, 0)}</td>
              <td className="mono">{heldTime(trade.heldBars)}</td>
              <td className="mono text-muted">{money(trade.fees + trade.slippage, 2)}</td>
              <td className={`mono ${pnlTone(trade.pnl)}`}>{money(trade.pnl, 2)}</td>
              <td className={`mono ${pnlTone(trade.returnPct)}`}>{percent(trade.returnPct, 2, true)}</td>
            </tr>)}</tbody>
          </table>
          {result.trades.length === 0 && <div className="empty-state">当前参数下没有触发成交。</div>}
        </> : <>
          <table className="data-table min-w-[900px]">
            <thead><tr><th className="align-left">UTC 决策日</th><th>状态</th><th>市场数量</th><th>可用 / 排除</th><th>入选配对</th><th className="align-left">Top 配对</th><th className="align-left">市场池来源</th></tr></thead>
            <tbody>{result.selections.map((selection) => {
              const universe = universes.get(selection.decisionTime);
              const pairText = selection.pairs.map((pair) => `${pair.rank}. ${pair.pairKey}`).join(' · ');
              return <tr key={selection.decisionTime}>
                <td className="align-left font-mono text-ink">{new Date(selection.decisionTime).toISOString().slice(0, 10)}</td>
                <td className={SELECTION_STATUS_TONES[selection.status]}>{SELECTION_STATUS_LABELS[selection.status]}</td>
                <td>{selection.requestedSymbolCount ?? universe?.symbols.length ?? '—'}</td>
                <td>{selection.readySymbolCount ?? '—'} / {selection.excludedSymbolCount ?? '—'}</td>
                <td>{selection.pairs.length}</td>
                <td className="align-left font-mono max-w-[380px] truncate" title={pairText}>{pairText || '—'}</td>
                <td className="align-left text-[10px] font-mono">{universe ? `${MARKET_SOURCE_LABELS[universe.actualSource ?? universe.source]} · ${universe.status}${universe.estimated ? ' · 估算' : ''}` : '—'}</td>
              </tr>;
            })}</tbody>
          </table>
          {result.selections.length === 0 && <div className="empty-state">没有每日选池审计记录。</div>}
        </>}
      </div>
    </section>
  </div>;
}

export function BacktestMetricsSidebar({ result }: { result: WalkForwardBacktestResult | null }) {
  if (!result) {
    return <aside className="backtest-metrics-sidebar" aria-label="回测核心指标">
      <header className="backtest-metrics-head"><span className="eyebrow">KEY METRICS</span><h3>核心指标</h3></header>
      <div className="backtest-metrics-body">
        <div className="backtest-metrics-row"><span>最终权益</span><strong>—</strong></div>
        <div className="backtest-metrics-row"><span>累计收益</span><strong className="text-muted">—</strong></div>
        <div className="backtest-metrics-row"><span>最大回撤</span><strong className="text-muted">—</strong></div>
        <div className="backtest-metrics-row"><span>夏普比率</span><strong>—</strong></div>
        <div className="backtest-metrics-row"><span>胜率</span><strong>—</strong></div>
        <div className="backtest-metrics-row"><span>完成交易</span><strong>—</strong></div>
      </div>
    </aside>;
  }
  const metrics = result.metrics;
  return <aside className="backtest-metrics-sidebar" aria-label="回测核心指标">
    <header className="backtest-metrics-head"><span className="eyebrow">KEY METRICS</span><h3>核心指标</h3></header>
    <div className="backtest-metrics-body">
      <div className="backtest-metrics-row"><span>最终权益</span><strong>{money(metrics.finalCapital, 0)}</strong></div>
      <div className="backtest-metrics-row"><span>累计收益</span><strong className={pnlTone(metrics.totalReturnPct)}>{percent(metrics.totalReturnPct, 2, true)}</strong></div>
      <div className="backtest-metrics-row"><span>最大回撤</span><strong className="text-accent-rose">{percent(metrics.maxDrawdownPct, 2)}</strong></div>
      <div className="backtest-metrics-row"><span>夏普比率</span><strong>{metrics.sharpe === null ? '—' : metrics.sharpe.toFixed(2)}</strong></div>
      <div className="backtest-metrics-row"><span>胜率</span><strong>{metrics.winRate === null ? '—' : percent(metrics.winRate * 100, 1)}</strong></div>
      <div className="backtest-metrics-row"><span>完成交易</span><strong>{metrics.tradeCount}</strong></div>
    </div>
  </aside>;
}

function ChartTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload: { tooltipLabel: string; equity: number; returnPct: number; cash: number; openPositions: number } }> }) {
  if (!active || !payload?.length) return null;
  const point = payload[0]?.payload;
  if (!point) return null;
  return <div className="chart-tooltip"><strong>{point.tooltipLabel}</strong><span>账户权益 <b>{money(point.equity)}</b></span><span>累计收益 <b>{percent(point.returnPct, 2, true)}</b></span><span>可用现金 <b>{money(point.cash)}</b></span><span>持仓配对 <b>{point.openPositions}</b></span></div>;
}
