import { ArrowDown, Layers, XCircle } from 'lucide-react';
import type { PaperPositionView } from '../../../../shared/types';
import { lagDuration, money, number, percent, tone } from '../../lib/format';

interface Props { positions: PaperPositionView[]; onClose: (pairKey: string) => void; busy: boolean; }

function legLabel(direction: 1 | -1): string { return direction === 1 ? 'LONG' : 'SHORT'; }

export function PositionsTable({ positions, onClose, busy }: Props) {
  return <div className="overflow-x-auto">
    <table className="data-table min-w-[1000px]">
      <thead><tr><th className="align-left">PAIR</th><th className="align-left">LEGS</th><th>HELD</th><th>NOTIONAL</th><th>MARGIN</th><th>FUNDING</th><th>UNREALIZED</th><th>RETURN</th><th>TP / SL</th><th /></tr></thead>
      <tbody>{positions.map((position) => <tr key={position.id}>
        <td className="align-left"><div className="pair-name"><strong className="text-ink">{position.leaderLeg.symbol}</strong><ArrowDown size={13} className="text-muted-soft" /><strong className="text-ink">{position.followerLeg.symbol}</strong><small className="text-muted-soft text-[11px]">{lagDuration(position.lagBars)} lag · {position.side === 'long_follower' ? 'positive' : 'inverse'}</small></div></td>
        <td className="align-left"><div className="flex flex-col gap-0.5 text-[11px] font-mono">
          <span className={position.leaderLeg.direction === 1 ? 'text-accent-emerald' : 'text-accent-rose'}>{legLabel(position.leaderLeg.direction)} {position.leaderLeg.symbol} <b className="text-ink font-medium">{number(position.leaderLeg.size, 4)}</b> @ {number(position.leaderLeg.price, position.leaderLeg.price < 1 ? 6 : 2)}</span>
          <span className={position.followerLeg.direction === 1 ? 'text-accent-emerald' : 'text-accent-rose'}>{legLabel(position.followerLeg.direction)} {position.followerLeg.symbol} <b className="text-ink font-medium">{number(position.followerLeg.size, 4)}</b> @ {number(position.followerLeg.price, position.followerLeg.price < 1 ? 6 : 2)}</span>
        </div></td>
        <td className="mono">{lagDuration(position.heldBars)} / {lagDuration(position.maxHoldBars)}</td>
        <td className="mono strong-number">{money(position.notional, 2, true)}</td>
        <td className="mono">{money(position.margin, 2, true)}</td>
        <td className={`mono funding ${tone(position.fundingAccrued)}`}>{money(position.fundingAccrued)}</td>
        <td className={`mono ${tone(position.unrealizedPnl)}`}>{position.unrealizedPnl === null ? '—' : money(position.unrealizedPnl)}</td>
        <td className={`mono ${tone(position.returnPct)}`}>{position.returnPct === null ? '—' : percent(position.returnPct, 2, true)}</td>
        <td className="mono muted-number">{percent(position.takeProfitPct * 100, 1)} / {percent(-position.stopLossPct * 100, 1)}</td>
        <td><button className="text-button" disabled={busy} onClick={() => onClose(position.pairKey)}><XCircle size={13} /> CLOSE</button></td>
      </tr>)}</tbody>
    </table>
    {positions.length === 0 && <div className="empty-state"><Layers size={19} /><span>没有开放的配对仓位。每根已收盘 15m bar 评估一次冲击信号。</span></div>}
  </div>;
}
