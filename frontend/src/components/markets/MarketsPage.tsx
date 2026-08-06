import { useEffect, useState } from 'react';
import type { CandleBar, MarketRankingItem, MarketRankingSnapshot } from '../../../../shared/types';
import { fetchCandles } from '../../lib/api';
import { MarketDetailPanel } from './MarketDetailPanel';
import { VolumeRankingTable } from './VolumeRankingTable';

interface Props { snapshot: MarketRankingSnapshot | null; selected: string | null; onSelect: (item: MarketRankingItem) => void; onClearSelection: () => void; }

export function MarketsPage({ snapshot, selected, onSelect, onClearSelection }: Props) {
  const rows = snapshot?.rankings ?? [];
  const focus = rows.find((item) => item.symbol === selected) ?? null;
  const [candles, setCandles] = useState<CandleBar[]>([]);
  const [candleLoading, setCandleLoading] = useState(false);
  const [candleError, setCandleError] = useState<string | null>(null);
  useEffect(() => {
    if (!focus) { setCandles([]); return; }
    let cancelled = false;
    setCandleLoading(true);
    setCandleError(null);
    void fetchCandles(focus.symbol, 72).then((result) => { if (!cancelled) setCandles(result); }).catch((error: unknown) => { if (!cancelled) setCandleError(error instanceof Error ? error.message : String(error)); }).finally(() => { if (!cancelled) setCandleLoading(false); });
    return () => { cancelled = true; };
  }, [focus?.symbol]);

  return <div className="p-2 min-[1120px]:flex-1 min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col min-[1120px]:overflow-hidden"><div className="grid grid-cols-[minmax(0,1fr)_minmax(350px,430px)] gap-3 mt-3 min-[1120px]:mt-2.5 min-[1120px]:flex-1 min-[1120px]:min-h-0 max-[1120px]:grid-cols-1"><section className="mt-4 border border-hairline bg-surface-card rounded-xl min-w-0 min-h-0 flex flex-col min-[1120px]:mt-0 min-[1120px]:overflow-hidden"><div className="flex items-center justify-between gap-4 min-h-[67px] px-4 py-3.5 border-b border-hairline min-[1120px]:flex-none min-[1120px]:min-h-0 min-[1120px]:py-2.5 min-[1120px]:px-4"><div><h2 className="mt-1.5 text-primary text-base font-bold min-[1120px]:mt-1 min-[1120px]:text-sm">成交额 Top 50</h2></div><div className="inline-flex items-center gap-1.5 text-muted text-[11px] font-mono whitespace-nowrap"><span><i className="inline-block w-1.5 h-1.5 mr-1 rounded-full bg-accent-emerald" /> {rows.length} markets shown</span></div></div><VolumeRankingTable rows={rows} onSelect={onSelect} selected={selected} /></section><MarketDetailPanel market={focus} candles={candles} loading={candleLoading} error={candleError} onClose={onClearSelection} /></div></div>;
}