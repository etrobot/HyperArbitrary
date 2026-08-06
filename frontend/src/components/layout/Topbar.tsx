import type { ReactNode } from 'react';

interface TopbarProps { title: string; children?: ReactNode; }

export function Topbar({ title, children }: TopbarProps) {
  return <header className="sticky top-0 z-30 flex h-14 items-center gap-5 border-b border-hairline bg-bg/88 px-7 backdrop-blur-xl max-[820px]:px-3.5 max-[820px]:pl-[58px] max-[520px]:gap-2 max-[520px]:pr-2.5">
    <div className="inline-flex items-center gap-2.5 min-w-max"><span className="w-0.5 h-6 bg-primary rounded-sm shadow-[0_0_14px_rgba(250,255,105,.45)]" /><h1 className="m-0 text-primary font-semibold text-base font-mono tracking-widest max-[520px]:text-xs max-[520px]:tracking-wider">{title}</h1></div>
    {children}
  </header>;
}