import { ArrowDownUp, ChevronRight, Filter } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { MarketRankingItem } from '../../../../shared/types';
import { money, number, percent, tone } from '../../lib/format';

interface Props { rows: MarketRankingItem[]; onSelect: (item: MarketRankingItem) => void; selected: string | null; }
type MarketFilter = 'all' | 'native' | 'hip3';

function change(item: MarketRankingItem): number | null { return item.prevDayPx && item.prevDayPx > 0 ? (item.markPx / item.prevDayPx - 1) * 100 : null; }

export function VolumeRankingTable({ rows, onSelect, selected }: Props) {
  const [filter, setFilter] = useState<MarketFilter>('all');
  const [search, setSearch] = useState('');
  const visible = useMemo(() => rows.filter((item) => (filter === 'all' || item.marketType === filter) && (item.symbol.toLowerCase().includes(search.toLowerCase()) || (item.displaySymbol ?? '').toLowerCase().includes(search.toLowerCase()))), [filter, rows, search]);
  return <div className="table-wrap"><div className="table-toolbar"><div className="segmented"><button className={filter === 'all' ? 'selected' : ''} onClick={() => setFilter('all')}>ALL <b>{rows.length}</b></button><button className={filter === 'native' ? 'selected' : ''} onClick={() => setFilter('native')}>NATIVE</button><button className={filter === 'hip3' ? 'selected' : ''} onClick={() => setFilter('hip3')}>HIP-3</button></div><label className="search-field"><Filter size={14} /><input placeholder="Filter symbol" value={search} onChange={(event) => setSearch(event.target.value)} /></label></div><table className="data-table market-table"><thead><tr><th className="align-left">RANK</th><th className="align-left">MARKET</th><th>TYPE</th><th>MARK PRICE</th><th>24H CHANGE</th><th>24H NOTIONAL</th><th>FUNDING / H</th><th>IMPACT SPREAD</th><th /></tr></thead><tbody>{visible.map((item) => { const dayChange = change(item); return <tr className={selected === item.symbol ? 'row-selected' : ''} key={item.symbol} onClick={() => onSelect(item)}><td className="rank-cell align-left">{String(item.rank).padStart(2, '0')}</td><td className="align-left"><div className="market-name"><span className="market-icon">{(item.displaySymbol ?? item.symbol).slice(0, 1)}</span><span><strong>{item.displaySymbol ?? item.symbol}</strong><small>{item.symbol}</small></span></div></td><td><span className={`type-badge ${item.marketType === 'hip3' ? 'hip3' : ''}`}>{item.marketType === 'hip3' ? 'HIP-3' : 'PERP'}</span></td><td className="mono">{number(item.markPx, item.markPx < 1 ? 6 : 2)}</td><td className={`mono ${tone(dayChange)}`}>{percent(dayChange, 2, true)}</td><td className="mono strong-number">{money(item.dayNtlVlm, 2, true)}</td><td className="mono funding">{item.funding === null ? '—' : `${(item.funding * 100).toFixed(4)}%`}</td><td className="mono">{item.spreadBps === null ? '—' : `${item.spreadBps.toFixed(2)} bp`}</td><td><ChevronRight size={15} className="row-arrow" /></td></tr>; })}</tbody></table>{visible.length === 0 && <div className="empty-state"><ArrowDownUp size={19} /><span>No eligible markets match this filter.</span></div>}</div>;
}
