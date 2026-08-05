import { useMemo, useState } from 'react';
import { ArrowDown, ScrollText } from 'lucide-react';
import type { PaperOrder, PaperSkipReason, PaperTrade } from '../../../../shared/types';
import { money, number, percent, time, tone } from '../../lib/format';

interface Props { trades: PaperTrade[]; orders: PaperOrder[]; }
type LogTab = 'trades' | 'skipped';

const SKIP_LABELS: Record<PaperSkipReason, string> = {
  no_signal: '冲击未达 z 门槛',
  already_open: '该配对已有持仓',
  max_positions: '已达最大持仓数',
  symbol_exposure: '单标的净敞口超限',
  cost_floor: '预期收益不足往返成本 3 倍',
  size_rounding: '按 szDecimals 取整后为 0',
  insufficient_cash: '现金不足以覆盖保证金与手续费',
  missing_price: '缺少可成交价格',
  insufficient_history: '共同历史不足或数据陈旧',
  account_liquidated: '账户已强平',
};

export function TradeLog({ trades, orders }: Props) {
  const [tab, setTab] = useState<LogTab>('trades');
  const skipped = useMemo(() => orders.filter((order) => order.status === 'skipped'), [orders]);
  return <div className="table-wrap">
    <div className="table-toolbar"><div className="segmented">
      <button className={tab === 'trades' ? 'selected' : ''} onClick={() => setTab('trades')}>FILLS <b>{trades.length}</b></button>
      <button className={tab === 'skipped' ? 'selected' : ''} onClick={() => setTab('skipped')}>SKIPPED <b>{skipped.length}</b></button>
    </div></div>
    {tab === 'trades'
      ? <>
        <table className="data-table paper-trades-table">
          <thead><tr><th className="align-left">TIME</th><th className="align-left">PAIR</th><th>ACTION</th><th>REASON</th><th>NOTIONAL</th><th>FEES</th><th>SLIPPAGE</th><th>FUNDING</th><th>PNL</th><th>RETURN</th></tr></thead>
          <tbody>{trades.map((trade) => <tr key={trade.id}>
            <td className="align-left mono">{time(trade.barTimestamp)}</td>
            <td className="align-left"><div className="pair-name"><strong>{trade.leaderLeg.symbol}</strong><ArrowDown size={13} /><strong>{trade.followerLeg.symbol}</strong><small>{trade.side === 'long_follower' ? 'LONG LAG' : 'SHORT LAG'}</small></div></td>
            <td><span className={`type-badge ${trade.action === 'open' ? '' : 'hip3'}`}>{trade.action.toUpperCase()}</span></td>
            <td>{trade.exitReason ? trade.exitReason.replaceAll('_', ' ') : '—'}</td>
            <td className="mono strong-number">{money(trade.notional, 2, true)}</td>
            <td className="mono">{money(trade.fees)}</td>
            <td className="mono">{money(trade.slippage)}</td>
            <td className={`mono funding ${tone(trade.funding)}`}>{money(trade.funding)}</td>
            <td className={`mono ${tone(trade.action === 'close' ? trade.pnl : null)}`}>{trade.action === 'close' ? money(trade.pnl) : '—'}</td>
            <td className={`mono ${tone(trade.action === 'close' ? trade.returnPct : null)}`}>{trade.action === 'close' ? percent(trade.returnPct, 2, true) : '—'}</td>
          </tr>)}</tbody>
        </table>
        {trades.length === 0 && <div className="empty-state"><ScrollText size={19} /><span>还没有模拟成交。</span></div>}
      </>
      : <>
        <table className="data-table paper-skip-table">
          <thead><tr><th className="align-left">BAR</th><th className="align-left">PAIR</th><th>SIGNAL Z</th><th className="align-left">SKIP REASON</th></tr></thead>
          <tbody>{skipped.map((order) => <tr key={order.id}>
            <td className="align-left mono">{time(order.barTimestamp)}</td>
            <td className="align-left"><div className="pair-name"><strong>{order.leader}</strong><ArrowDown size={13} /><strong>{order.follower}</strong><small>{order.pairKey}</small></div></td>
            <td className="mono">{order.signalZ === null ? '—' : number(order.signalZ, 2)}</td>
            <td className="align-left">{SKIP_LABELS[order.skipReason as PaperSkipReason] ?? order.skipReason ?? '—'}</td>
          </tr>)}</tbody>
        </table>
        {skipped.length === 0 && <div className="empty-state"><ScrollText size={19} /><span>本轮没有被跳过的候选配对。</span></div>}
      </>}
  </div>;
}
