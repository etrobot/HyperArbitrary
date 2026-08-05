import { Database, RefreshCw, Wifi } from 'lucide-react';
import { time } from '../../lib/format';

interface TopbarProps { capturedAt: string | null; universeCount: number | null; eligibleCount: number | null; refreshing: boolean; onRefresh: () => void; coveragePct?: number | null; onOpenData?: () => void; }

export function Topbar({ capturedAt, universeCount, eligibleCount, refreshing, onRefresh, coveragePct, onOpenData }: TopbarProps) {
  return <header className="topbar"><div className="topbar-brand"><span className="topbar-dot" /><span>HYPERLIQUID <b>RESEARCH</b></span></div><div className="topbar-stats"><span><Database size={13} /> UNIVERSE <b>{universeCount ?? '—'}</b></span><em>·</em><span className="green">TOP VOLUME <b>{eligibleCount ?? '—'}</b></span><em>·</em><span>SNAPSHOT <b>{time(capturedAt)}</b></span>{typeof coveragePct === 'number' && <><em>·</em><button className="topbar-link" onClick={onOpenData} title="查看行情覆盖与回补进度">HISTORY <b>{coveragePct.toFixed(0)}%</b></button></>}</div><div className="topbar-actions"><span className="online"><Wifi size={13} /> API ONLINE</span><button className="icon-button" title="刷新市场快照" onClick={onRefresh} disabled={refreshing}><RefreshCw size={15} className={refreshing ? 'spin' : ''} /></button></div></header>;
}
