import { Activity, BarChart3, Bot, FlaskConical, Gauge, Menu, MoonStar } from 'lucide-react';

export type AppView = 'markets' | 'research' | 'backtest' | 'offhours' | 'paper';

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
  { id: 'backtest', label: 'Backtest', detail: '双腿回测', icon: Gauge },
  { id: 'offhours', label: 'Off-Hours', detail: '休市偏离', icon: MoonStar },
  { id: 'paper', label: 'Paper Trading', detail: '模拟交易', icon: Bot },
];

export function Sidebar({ view, open, onChange, onClose, onOpen }: SidebarProps) {
  return <>
    <button className="fixed top-3 left-3 z-50 grid size-8 place-items-center border border-hairline bg-surface-card text-muted max-[820px]:flex hidden" aria-label="打开导航" onClick={onOpen}><Menu size={18} /></button>
    <aside className={`sidebar fixed inset-y-0 left-0 z-40 flex w-[52px] flex-col items-center border-r border-hairline bg-bg/96 py-3.5 pb-3 max-[820px]:w-[220px] max-[820px]:-translate-x-full max-[820px]:items-stretch max-[820px]:p-[22px_13px_18px] ${open ? 'max-[820px]:translate-x-0' : ''}`}>
      <div className="flex items-center justify-center pb-4 max-[820px]:justify-start"><span className="grid size-8 place-items-center border border-primary-border bg-primary-soft text-primary text-2xl leading-none rounded-md">⌁</span></div>
      <nav className="flex flex-col">{items.map(({ id, label, detail, icon: Icon }) => <button key={id} className={`nav-item relative mb-1 grid size-10 place-items-center border border-transparent bg-transparent text-muted cursor-pointer rounded-lg transition-colors duration-150 max-[820px]:flex max-[820px]:w-full max-[820px]:h-auto max-[820px]:items-center max-[820px]:gap-2.5 max-[820px]:p-2.5 max-[820px]:rounded-none hover:text-ink hover:bg-surface-card ${view === id ? 'border-primary-border/20 bg-primary-soft text-primary' : ''}`} onClick={() => { onChange(id); onClose(); }} title={`${label} · ${detail}`}><Icon size={18} /><span className="nav-tooltip absolute left-[calc(100%+10px)] top-1/2 -translate-y-1/2 flex flex-col gap-0.5 px-2.5 py-1.5 border border-hairline bg-bg/96 rounded-md whitespace-nowrap pointer-events-none opacity-0 transition-opacity duration-150 z-50 max-[820px]:static max-[820px]:translate-y-0 max-[820px]:opacity-100 max-[820px]:pointer-events-auto max-[820px]:p-0 max-[820px]:border-0 max-[820px]:bg-transparent max-[820px]:rounded-none"><strong className="font-semibold text-[11px] font-mono tracking-wider text-ink">{label}</strong><small className="text-muted-soft text-[11px]">{detail}</small></span>{view === id && <i className="absolute -left-px w-0.5 h-[22px] bg-primary rounded-sm max-[820px]:-right-px max-[820px]:left-auto" />}</button>)}</nav>
      <div className="mt-auto grid place-items-center pt-2.5 border-t border-hairline text-primary max-[820px]:border-hairline"><Activity size={14} /></div>
    </aside>
  </>;
}