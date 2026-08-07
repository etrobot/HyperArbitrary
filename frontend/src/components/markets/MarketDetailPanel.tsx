import { Activity, BarChart3, CandlestickChart, CircleDot, Clock3, X } from 'lucide-react';
import type { CandleBar, MarketRankingItem } from '../../../../shared/types';
import { money, number, percent, tone } from '../../lib/format';

interface Props {
  market: MarketRankingItem | null;
  candles: CandleBar[];
  loading: boolean;
  error: string | null;
  onClose: () => void;
}

function shortTime(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit' });
}

function CandleChart({ candles }: { candles: CandleBar[] }) {
  if (!candles.length) return <div className="min-h-[282px] flex flex-col items-center justify-center gap-2 text-muted text-center text-[11px] leading-relaxed min-[1120px]:min-h-[249px]"><CandlestickChart size={20} className="text-primary" /><span>暂无 K 线数据，请先在数据页回补历史行情。</span></div>;
  const width = 680;
  const height = 357;
  const left = 42;
  const right = 12;
  const top = 12;
  const bottom = 28;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const low = Math.min(...candles.map((candle) => candle.low));
  const high = Math.max(...candles.map((candle) => candle.high));
  const padding = (high - low || high * 0.01 || 1) * 0.08;
  const chartLow = low - padding;
  const chartHigh = high + padding;
  const y = (value: number) => top + ((chartHigh - value) / (chartHigh - chartLow)) * plotHeight;
  const step = plotWidth / candles.length;
  const bodyWidth = Math.max(2, Math.min(8, step * 0.58));
  const gridValues = [chartHigh, chartHigh - (chartHigh - chartLow) / 2, chartLow];
  const latest = candles.at(-1)!;

  return <div className="mt-1.5">
    <svg className="market-candle-chart block w-full h-auto min-h-[240px] min-[1120px]:min-h-[218px]" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="15 分钟 K 线图">
      {gridValues.map((value) => <g key={value}><line x1={left} x2={width - right} y1={y(value)} y2={y(value)} /><text x={left - 7} y={y(value) + 3}>{number(value, value < 1 ? 5 : 2)}</text></g>)}
      {candles.map((candle, index) => {
        const x = left + step * index + step / 2;
        const rising = candle.close >= candle.open;
        const color = rising ? '#44e3ae' : '#e58a79';
        const bodyTop = y(Math.max(candle.open, candle.close));
        const bodyHeight = Math.max(1.5, Math.abs(y(candle.open) - y(candle.close)));
        return <g key={candle.timestamp}>
          <line className="candle-wick" x1={x} x2={x} y1={y(candle.high)} y2={y(candle.low)} style={{ stroke: color }} />
          <rect x={x - bodyWidth / 2} y={bodyTop} width={bodyWidth} height={bodyHeight} style={{ fill: rising ? 'rgba(68,227,174,.72)' : 'rgba(229,138,121,.72)', stroke: color }} />
        </g>;
      })}
      {[0, Math.floor(candles.length / 2), candles.length - 1].filter((index, i, all) => index >= 0 && all.indexOf(index) === i).map((index) => <text className="candle-label" key={index} x={left + step * index + step / 2} y={height - 8} textAnchor={index === candles.length - 1 ? 'end' : index === 0 ? 'start' : 'middle'}>{shortTime(candles[index]!.timestamp)}</text>)}
    </svg>
    <div className="flex items-center gap-2 px-0.5 pt-0.5 text-muted-soft text-[11px] font-mono"><span className="inline-flex items-center gap-1"><i className="inline-block w-2.5 h-0.5 bg-accent-emerald" />涨</span><span className="inline-flex items-center gap-1"><i className="inline-block w-2.5 h-0.5 bg-accent-rose" />跌</span><span className="ml-auto">{candles.length} bars · 15m</span><span>LAST {number(latest.close, latest.close < 1 ? 6 : 2)}</span></div>
  </div>;
}

export function MarketDetailPanel({ market, candles, loading, error, onClose }: Props) {
  if (!market) return <aside className="min-w-0 min-h-0 self-stretch overflow-y-auto p-4 border border-hairline bg-surface-card rounded-xl flex flex-col items-center justify-center gap-2 text-muted text-center max-[1120px]:min-h-[520px]"><CircleDot size={23} className="text-muted-soft" /><strong className="text-ink font-medium text-xs font-mono">选择一个市场查看详情</strong><span className="max-w-[230px] leading-relaxed">点击左侧排行榜中的任意市场，这里会展示实时指标和 15 分钟 K 线。</span></aside>;
  const displaySymbol = market.displaySymbol ?? market.symbol;
  const dayChange = market.prevDayPx && market.prevDayPx > 0 ? (market.markPx / market.prevDayPx - 1) * 100 : null;
  const candle = candles.at(-1);
  return <aside className="market-detail-panel min-w-0 min-h-0 self-stretch overflow-y-auto p-4 border border-hairline bg-surface-card rounded-xl max-[520px]:p-3 min-[1120px]:p-3.5">
    <div className="flex justify-between gap-2.5"><div><span className="inline-flex items-center gap-1.5 text-primary font-medium text-[11px] font-mono tracking-[.15em]">MARKET DETAIL / RANK {market.rank}</span><h2 className="mt-1.5 text-ink font-semibold text-[21px] font-mono tracking-tight max-[520px]:text-lg">{displaySymbol}</h2><small className="block text-muted text-[11px] font-mono whitespace-nowrap overflow-hidden text-ellipsis">{market.marketType === 'hip3' ? `HIP-3 · ${market.dex ?? 'xyz'}` : 'Native Hyperliquid Perpetual'} · {market.symbol}</small></div><button className="grid size-8 place-items-center border border-hairline bg-surface-card text-muted cursor-pointer rounded-md hover:text-ink hover:border-hairline-strong" onClick={onClose} aria-label="关闭详情"><X size={15} /></button></div>
    <div className="grid grid-cols-2 gap-2 mt-3.5 p-2.5 border border-primary/22 bg-gradient-to-br from-primary/8 to-surface-card/35 rounded-lg min-[1120px]:mt-3 min-[1120px]:p-2"><div className="min-w-0 flex flex-col gap-1"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">MARK PRICE</small><strong className="text-ink font-semibold text-lg font-mono max-[520px]:text-base">{number(market.markPx, market.markPx < 1 ? 6 : 2)}</strong><span className={`text-muted text-[11px] font-mono ${tone(dayChange)}`}>{percent(dayChange, 2, true)} <em className="text-muted-soft not-italic text-[11px]">24H</em></span></div><div className="min-w-0 flex flex-col gap-1"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">24H NOTIONAL</small><strong className="text-ink font-semibold text-lg font-mono max-[520px]:text-base">{money(market.dayNtlVlm, 2, true)}</strong><span className="text-muted text-[11px] font-mono">ranked volume</span></div></div>
    <div className="grid grid-cols-2 gap-px mt-2 border border-hairline bg-hairline"><div className="min-w-0 flex flex-col gap-1 p-2 bg-surface-card min-[1120px]:p-2"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">FUNDING / H</small><strong className="text-accent-blue font-semibold text-xs font-mono">{market.funding === null ? '—' : `${(market.funding * 100).toFixed(4)}%`}</strong></div><div className="min-w-0 flex flex-col gap-1 p-2 bg-surface-card min-[1120px]:p-2"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">OPEN INTEREST</small><strong className="text-ink font-semibold text-xs font-mono">{market.openInterest === null ? '—' : money(market.openInterest * market.markPx, 1, true)}</strong></div><div className="min-w-0 flex flex-col gap-1 p-2 bg-surface-card min-[1120px]:p-2"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">ORACLE PREMIUM</small><strong className="text-ink font-semibold text-xs font-mono">{market.oraclePx ? percent((market.markPx / market.oraclePx - 1) * 100, 3, true) : '—'}</strong></div><div className="min-w-0 flex flex-col gap-1 p-2 bg-surface-card min-[1120px]:p-2"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">IMPACT SPREAD</small><strong className="text-ink font-semibold text-xs font-mono">{market.spreadBps === null ? '—' : `${market.spreadBps.toFixed(2)} bp`}</strong></div></div>
    <section className="mt-2 px-2 py-2.5 border border-hairline bg-bg/55 rounded-lg min-[1120px]:mt-2"><div className="flex items-center justify-between gap-2 px-0.5 text-muted-soft font-medium text-[11px] font-mono tracking-wider"><span className="inline-flex items-center gap-1.5"><BarChart3 size={14} className="text-primary" /> PRICE ACTION</span><small className="inline-flex items-center gap-1.5 text-muted-soft text-[11px] font-mono"><Clock3 size={12} /> 15M CANDLES</small></div>{loading ? <div className="min-h-[282px] flex flex-col items-center justify-center gap-2 text-muted text-center text-[11px] leading-relaxed min-[1120px]:min-h-[249px]"><Activity className="animate-[spin_1s_linear_infinite]" size={19} /><span>加载 K 线…</span></div> : error ? <div className="min-h-[282px] flex flex-col items-center justify-center gap-2 text-muted text-center text-[11px] leading-relaxed min-[1120px]:min-h-[249px]"><span>{error}</span></div> : <CandleChart candles={candles} />}</section>
    <div className="grid grid-cols-4 gap-px mt-2 border border-hairline bg-hairline"><div className="min-w-0 flex flex-col gap-1 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">OPEN</small><strong className="text-ink font-semibold text-xs font-mono">{candle ? number(candle.open, candle.open < 1 ? 6 : 2) : '—'}</strong></div><div className="min-w-0 flex flex-col gap-1 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">HIGH</small><strong className="text-accent-emerald font-semibold text-xs font-mono">{candle ? number(candle.high, candle.high < 1 ? 6 : 2) : '—'}</strong></div><div className="min-w-0 flex flex-col gap-1 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">LOW</small><strong className="text-accent-rose font-semibold text-xs font-mono">{candle ? number(candle.low, candle.low < 1 ? 6 : 2) : '—'}</strong></div><div className="min-w-0 flex flex-col gap-1 p-2 bg-surface-card"><small className="text-muted-soft font-medium text-[11px] font-mono tracking-wider">CLOSE</small><strong className="text-ink font-semibold text-xs font-mono">{candle ? number(candle.close, candle.close < 1 ? 6 : 2) : '—'}</strong></div></div>
    <p className="mt-2 mx-0.5 text-muted-soft text-[11px] leading-relaxed">行情指标来自顶部快照 · K 线来源为本地已回补的 Hyperliquid 15m 历史数据。</p>
  </aside>;
}
