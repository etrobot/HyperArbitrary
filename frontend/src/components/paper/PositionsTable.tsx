import { ArrowDown, Layers, XCircle } from 'lucide-react';
import type { PaperPositionView } from '../../../../shared/types';
import { money, number, percent, tone } from '../../lib/format';

interface Props { positions: PaperPositionView[]; onClose: (pairKey: string) => void; busy: boolean; }

function legLabel(direction: 1 | -1): string { return direction === 1 ? 'LONG' : 'SHORT'; }

export function PositionsTable({ positions, onClose, busy }: Props) {
  return <div className="table-wrap">
    <table className="data-table paper-positions-table">
      <thead><tr><th className="align-left">PAIR</th><th className="align-left">LEGS</th><th>HELD</th><th>NOTIONAL</th><th>MARGIN</th><th>FUNDING</th><th>UNREALIZED</th><th>RETURN</th><th>TP / SL</th><th /></tr></thead>
      <tbody>{positions.map((position) => <tr key={position.id}>
        <td className="align-left"><div className="pair-name"><strong>{position.leaderLeg.symbol}</strong><ArrowDown size={13} /><strong>{position.followerLeg.symbol}</strong><small>{position.lagBars}h lag · {position.side === 'long_follower' ? 'positive' : 'inverse'}</small></div></td>
        <td className="align-left"><div className="leg-stack">
          <span className={position.leaderLeg.direction === 1 ? 'leg-long' : 'leg-short'}>{legLabel(position.leaderLeg.direction)} {position.leaderLeg.symbol} <b>{number(position.leaderLeg.size, 4)}</b> @ {number(position.leaderLeg.price, position.leaderLeg.price < 1 ? 6 : 2)}</span>
          <span className={position.followerLeg.direction === 1 ? 'leg-long' : 'leg-short'}>{legLabel(position.followerLeg.direction)} {position.followerLeg.symbol} <b>{number(position.followerLeg.size, 4)}</b> @ {number(position.followerLeg.price, position.followerLeg.price < 1 ? 6 : 2)}</span>
        </div></td>
        <td className="mono">{position.heldBars}/{position.maxHoldBars}h</td>
        <td className="mono strong-number">{money(position.notional, 2, true)}</td>
        <td className="mono">{money(position.margin, 2, true)}</td>
        <td className={`mono funding ${tone(position.fundingAccrued)}`}>{money(position.fundingAccrued)}</td>
        <td className={`mono ${tone(position.unrealizedPnl)}`}>{position.unrealizedPnl === null ? '—' : money(position.unrealizedPnl)}</td>
        <td className={`mono ${tone(position.returnPct)}`}>{position.returnPct === null ? '—' : percent(position.returnPct, 2, true)}</td>
        <td className="mono muted-number">{percent(position.takeProfitPct * 100, 1)} / {percent(-position.stopLossPct * 100, 1)}</td>
        <td><button className="text-button" disabled={busy} onClick={() => onClose(position.pairKey)}><XCircle size={13} /> CLOSE</button></td>
      </tr>)}</tbody>
    </table>
    {positions.length === 0 && <div className="empty-state"><Layers size={19} /><span>没有开放的配对仓位。小时任务在冲击信号触发时才会建仓。</span></div>}
  </div>;
}
