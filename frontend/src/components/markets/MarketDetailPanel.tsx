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
  if (!candles.length) return <div className="market-chart-empty"><CandlestickChart size={20} /><span>暂无 K 线数据，请先在数据页回补历史行情。</span></div>;
  const width = 680;
  const height = 238;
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

  return <div className="market-chart-wrap">
    <svg className="market-candle-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="1 小时 K 线图">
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
    <div className="market-chart-footer"><span><i className="chart-up" />涨</span><span><i className="chart-down" />跌</span><span className="chart-range">{candles.length} bars · 1h</span><span>LAST {number(latest.close, latest.close < 1 ? 6 : 2)}</span></div>
  </div>;
}

export function MarketDetailPanel({ market, candles, loading, error, onClose }: Props) {
  if (!market) return <aside className="market-detail-panel market-detail-placeholder"><CircleDot size={23} /><strong>选择一个市场查看详情</strong><span>点击左侧排行榜中的任意市场，这里会展示实时指标和 1 小时 K 线。</span></aside>;
  const displaySymbol = market.displaySymbol ?? market.symbol;
  const dayChange = market.prevDayPx && market.prevDayPx > 0 ? (market.markPx / market.prevDayPx - 1) * 100 : null;
  const candle = candles.at(-1);
  return <aside className="market-detail-panel">
    <div className="market-detail-head"><div><span className="eyebrow">MARKET DETAIL / RANK {market.rank}</span><h2>{displaySymbol}</h2><small>{market.marketType === 'hip3' ? `HIP-3 · ${market.dex ?? 'xyz'}` : 'Native Hyperliquid Perpetual'} · {market.symbol}</small></div><button className="icon-button" onClick={onClose} aria-label="关闭详情"><X size={15} /></button></div>
    <div className="market-price-strip"><div><small>MARK PRICE</small><strong>{number(market.markPx, market.markPx < 1 ? 6 : 2)}</strong><span className={tone(dayChange)}>{percent(dayChange, 2, true)} <em>24H</em></span></div><div><small>24H NOTIONAL</small><strong>{money(market.dayNtlVlm, 2, true)}</strong><span>ranked volume</span></div></div>
    <div className="market-stat-grid"><div><small>FUNDING / H</small><strong className="funding">{market.funding === null ? '—' : `${(market.funding * 100).toFixed(4)}%`}</strong></div><div><small>OPEN INTEREST</small><strong>{market.openInterest === null ? '—' : money(market.openInterest * market.markPx, 1, true)}</strong></div><div><small>ORACLE PREMIUM</small><strong>{market.oraclePx ? percent((market.markPx / market.oraclePx - 1) * 100, 3, true) : '—'}</strong></div><div><small>IMPACT SPREAD</small><strong>{market.spreadBps === null ? '—' : `${market.spreadBps.toFixed(2)} bp`}</strong></div></div>
    <section className="market-chart-section"><div className="market-detail-section-title"><span><BarChart3 size={14} /> PRICE ACTION</span><small><Clock3 size={12} /> 1H CANDLES</small></div>{loading ? <div className="market-chart-empty"><Activity className="spin" size={19} /><span>加载 K 线…</span></div> : error ? <div className="market-chart-empty"><span>{error}</span></div> : <CandleChart candles={candles} />}</section>
    <div className="market-ohlc"><div><small>OPEN</small><strong>{candle ? number(candle.open, candle.open < 1 ? 6 : 2) : '—'}</strong></div><div><small>HIGH</small><strong className="positive">{candle ? number(candle.high, candle.high < 1 ? 6 : 2) : '—'}</strong></div><div><small>LOW</small><strong className="negative">{candle ? number(candle.low, candle.low < 1 ? 6 : 2) : '—'}</strong></div><div><small>CLOSE</small><strong>{candle ? number(candle.close, candle.close < 1 ? 6 : 2) : '—'}</strong></div></div>
    <p className="market-detail-note">行情指标来自顶部快照 · K 线来源为本地已回补的 Hyperliquid 1h 历史数据。</p>
  </aside>;
}
