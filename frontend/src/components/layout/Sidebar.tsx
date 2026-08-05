import { Activity, BarChart3, Bot, Database, FlaskConical, Gauge, Menu, X } from 'lucide-react';

export type AppView = 'markets' | 'research' | 'data' | 'backtest' | 'paper';

interface SidebarProps {
  view: AppView;
  open: boolean;
  onChange: (view: AppView) => void;
  onClose: () => void;
  onOpen: () => void;
}

const items: Array<{ id: AppView; label: string; detail: string; icon: typeof Activity }> = [
  { id: 'markets', label: 'Markets', detail: '行情与研究池', icon: BarChart3 },
  { id: 'research', label: 'Lead-Lag Lab', detail: '配对发现', icon: FlaskConical },
  { id: 'data', label: 'Data Coverage', detail: '行情进度/覆盖', icon: Database },
  { id: 'backtest', label: 'Backtest', detail: '双腿回测', icon: Gauge },
  { id: 'paper', label: 'Paper Trading', detail: '模拟交易', icon: Bot },
];

export function Sidebar({ view, open, onChange, onClose, onOpen }: SidebarProps) {
  return <>
    <button className="mobile-menu" aria-label="打开导航" onClick={onOpen}><Menu size={18} /></button>
    <aside className={`sidebar ${open ? 'open' : ''}`}>
      <div className="sidebar-brand"><span className="brand-mark">⌁</span></div>
      <nav>{items.map(({ id, label, detail, icon: Icon }) => <button key={id} className={`nav-item ${view === id ? 'active' : ''}`} onClick={() => { onChange(id); onClose(); }} title={`${label} · ${detail}`}><Icon size={18} /><span className="nav-tooltip"><strong>{label}</strong><small>{detail}</small></span>{view === id && <i />}</button>)}</nav>
      <div className="sidebar-foot"><Activity size={14} /></div>
    </aside>
  </>;
}
