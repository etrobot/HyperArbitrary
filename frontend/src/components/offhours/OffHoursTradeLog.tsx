import type { OffHoursTrade } from '../../../../shared/types';
import { money, number, time } from '../../lib/format';

const EXIT_LABELS = {
  take_profit: '止盈',
  stop_loss: '止损',
  max_hold: '最长持有',
  reverted: '偏离回归',
  session_end: '窗口结束强平',
} as const;

function pnlTone(value: number): string {
  return value > 0 ? 'text-accent-emerald' : value < 0 ? 'text-accent-rose' : 'text-muted';
}

export function OffHoursTradeLog({ trades }: { trades: OffHoursTrade[] }) {
  if (!trades.length) {
    return <div className="empty-state">
      <strong className="text-ink font-medium">没有产生任何交易</strong>
      <p className="max-w-[420px]">
        休市期间的偏离没有触及开仓阈值，或预期边际不足以覆盖往返成本。
        可以调低「开仓偏离」再跑一次——上方逐段表里的偏离峰值就是合理阈值的参考。
      </p>
    </div>;
  }
  return <div className="overflow-x-auto">
    <table className="data-table min-w-[1200px]">
      <thead><tr>
        <th className="align-left">标的 / 休市段</th>
        <th>方向</th>
        <th>入场</th>
        <th>出场</th>
        <th title="入场时的偏离">入场偏离</th>
        <th title="扣除退出阈值和预估往返成本后的截面分 / 入场排名">截面分</th>
        <th title="出场时的偏离">出场偏离</th>
        <th>退出原因</th>
        <th title="核心仓名义金额">核心名义</th>
        <th title="对冲触发次数 / 对冲仓峰值占核心仓比例">对冲</th>
        <th title="纯价格变动，未扣成本">毛盈亏</th>
        <th>手续费</th>
        <th>滑点</th>
        <th title="正数表示净支付资金费">资金费</th>
        <th>净盈亏</th>
        <th title="相对核心仓名义">收益率</th>
      </tr></thead>
      <tbody>{trades.map((trade, index) => {
        const hedgeRatio = trade.coreSize > 0 ? trade.maxHedgeSize / trade.coreSize : 0;
        return <tr key={`${trade.symbol}-${trade.entryTimestamp}-${index}`}>
          <td className="align-left"><strong className="text-ink font-medium font-mono">{trade.ticker}</strong> <span className="text-muted-soft font-mono">{trade.sessionDate}</span></td>
          <td><span className={`type-badge ${trade.side === 'long' ? '' : 'hip3'}`}>{trade.side === 'long' ? '核心做多' : '核心做空'}</span></td>
          <td className="mono">{time(trade.entryTimestamp)}</td>
          <td className="mono">{time(trade.exitTimestamp)}</td>
          <td className="mono">{number(trade.entryDeviationPct)}%</td>
          <td className="mono">{number(trade.entryScorePct)}% · #{trade.entryRank}</td>
          <td className="mono">{number(trade.exitDeviationPct)}%</td>
          <td className="mono muted-number">{EXIT_LABELS[trade.exitReason]}</td>
          <td className="mono">{money(trade.coreSize * trade.corePrice, 0)}</td>
          <td className="mono">{trade.hedgeCount ? `${trade.hedgeCount} 次 · ${(hedgeRatio * 100).toFixed(0)}%` : '—'}</td>
          <td className={`mono ${pnlTone(trade.grossPnl)}`}>{number(trade.grossPnl)}</td>
          <td className="mono muted-number">{number(trade.fees)}</td>
          <td className="mono muted-number">{number(trade.slippage)}</td>
          <td className="mono funding">{number(trade.funding)}</td>
          <td className={`mono strong-number ${pnlTone(trade.pnl)}`}>{number(trade.pnl)}</td>
          <td className={`mono ${pnlTone(trade.returnPct)}`}>{number(trade.returnPct)}%</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
