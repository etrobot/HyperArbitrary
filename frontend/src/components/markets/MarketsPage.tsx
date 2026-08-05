import { ArrowUpRight, BarChart3, Info, Layers3, ShieldCheck, Zap } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { CandleBar, MarketRankingItem, MarketRankingSnapshot } from '../../../../shared/types';
import { money, number, percent, time } from '../../lib/format';
import { fetchCandles } from '../../lib/api';
import { MarketDetailPanel } from './MarketDetailPanel';
import { VolumeRankingTable } from './VolumeRankingTable';

interface Props { snapshot: MarketRankingSnapshot | null; selected: string | null; onSelect: (item: MarketRankingItem) => void; onClearSelection: () => void; onResearch: () => void; busy: boolean; }

export function MarketsPage({ snapshot, selected, onSelect, onClearSelection, onResearch, busy }: Props) {
  const rows = snapshot?.rankings ?? [];
  const focus = rows.find((item) => item.symbol === selected) ?? null;
  const [candles, setCandles] = useState<CandleBar[]>([]);
  const [candleLoading, setCandleLoading] = useState(false);
  const [candleError, setCandleError] = useState<string | null>(null);
  const totalVolume = rows.reduce((sum, row) => sum + row.dayNtlVlm, 0);
  useEffect(() => {
    if (!focus) { setCandles([]); return; }
    let cancelled = false;
    setCandleLoading(true);
    setCandleError(null);
    void fetchCandles(focus.symbol, 72).then((result) => { if (!cancelled) setCandles(result); }).catch((error: unknown) => { if (!cancelled) setCandleError(error instanceof Error ? error.message : String(error)); }).finally(() => { if (!cancelled) setCandleLoading(false); });
    return () => { cancelled = true; };
  }, [focus?.symbol]);

  return <div className="page-content markets-page"><section className="hero"><div><span className="eyebrow"><BarChart3 size={13} /> MARKET DISCOVERY / 01</span><h1>Liquidity <em>Universe</em></h1><p>成交额 Top 50 市场监控 · 点击列表查看详情与 1 小时 K 线。</p></div><div className="hero-actions"><div className="hero-note"><Info size={14} /><span>Last snapshot<br /><b>{time(snapshot?.capturedAt)}</b></span></div><button className="primary-button" onClick={onResearch} disabled={!snapshot || busy}><Zap size={15} /> {busy ? 'RUNNING…' : 'RUN RESEARCH'}</button></div></section><section className="metric-grid"><article className="metric-card"><span className="metric-icon green"><Layers3 size={17} /></span><div><small>UNIVERSE</small><strong>{snapshot?.universeCount ?? '—'}</strong><span>all perp markets</span></div></article><article className="metric-card green-card"><span className="metric-icon"><ShieldCheck size={17} /></span><div><small>TOP VOLUME POOL</small><strong>{snapshot?.eligibleCount ?? '—'}</strong><span>dayNtlVlm ranked</span></div></article><article className="metric-card"><span className="metric-icon amber"><ArrowUpRight size={17} /></span><div><small>TOP 50 NOTIONAL</small><strong>{money(totalVolume, 1, true)}</strong><span>24h turnover</span></div></article><article className="metric-card"><span className="metric-icon"><BarChart3 size={17} /></span><div><small>TOP MARKET</small><strong>{rows[0]?.displaySymbol ?? rows[0]?.symbol ?? '—'}</strong><span>{rows[0] ? money(rows[0].dayNtlVlm, 1, true) + ' / 24h' : 'waiting for data'}</span></div></article></section><div className="market-workspace"><section className="content-panel market-list-panel"><div className="section-heading"><div><span className="eyebrow">VOLUME RANKINGS</span><h2>成交额 Top 50</h2></div><div className="heading-meta"><span><i className="live-dot" /> {rows.length} markets shown</span><span>updated {time(snapshot?.capturedAt)}</span></div></div><div className="pool-explainer"><Info size={15} /><span>按 `dayNtlVlm` 降序取前 50；点击行在右侧查看详情。</span></div><VolumeRankingTable rows={rows} onSelect={onSelect} selected={selected} /></section><MarketDetailPanel market={focus} candles={candles} loading={candleLoading} error={candleError} onClose={onClearSelection} /></div></div>;
}
