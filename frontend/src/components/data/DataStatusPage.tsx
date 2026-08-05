import { Database, HardDriveDownload, RefreshCw } from 'lucide-react';
import type { BackfillRun, BackfillSummary, DataCoverage, SymbolCoverage } from '../../../../shared/types';
import { time } from '../../lib/format';

interface Props {
  coverage: DataCoverage | null;
  running: BackfillRun | null;
  lastBackfill: BackfillSummary | null;
  busy: boolean;
  onRefresh: () => void;
  onStartBackfill: () => void;
  onCancelBackfill: () => void;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function gapText(row: SymbolCoverage): string {
  if (!row.gapCount) return '完整';
  const first = row.gaps[0];
  if (first) return `${row.gapCount} 段 · 段${first.missingBars}h`;
  return `${row.gapCount} 段`;
}

export function DataStatusPage({ coverage, running, lastBackfill, busy, onRefresh, onStartBackfill, onCancelBackfill }: Props) {
  const rows = coverage?.symbols ?? [];
  const completeCount = rows.filter((r) => r.gapCount === 0 && r.expectedBars > 0).length;
  const gapSymbols = rows.filter((r) => r.gapCount > 0);
  const byCoverage = [...rows].sort((a, b) => a.coverageRatio - b.coverageRatio);
  const worst = byCoverage[0];
  const badSymbols = lastBackfill?.results.filter((r) => r.error) ?? [];

  return <div className="page-content"><section className="hero"><div><span className="eyebrow"><Database size={13} /> DATA COVERAGE / 00</span><h1>行情 <em>进度与结果</em></h1><p>按 1h 自然小时网格检查最近 210 天（180 研究 + 30 预热）的覆盖与缺口；回补为异步任务，可实时查看进度。</p></div><div className="hero-actions"><button className="icon-button" title="刷新覆盖状态" onClick={onRefresh} disabled={busy}><RefreshCw size={15} className={busy ? 'spin' : ''} /></button><button className="primary-button" onClick={onStartBackfill} disabled={busy || !!running}><HardDriveDownload size={15} /> {running ? `回补中 ${Math.round(running.progress * 100)}%` : 'BACKFILL 210D'}</button></div></section>

    <section className="metric-grid">
      <article className="metric-card"><span className="metric-icon"><Database size={17} /></span><div><small>OVERALL COVERAGE</small><strong>{coverage ? pct(coverage.overallCoverageRatio) : '—'}</strong><span>{coverage ? (coverage.complete ? '完整覆盖' : `${gapSymbols.length}/${rows.length} 合约有缺口`) : 'waiting for data'}</span></div></article>
      <article className="metric-card"><span className="metric-icon amber"><RefreshCw size={17} /></span><div><small>DATASET VERSION</small><strong style={{ fontSize: 12 }}>{coverage?.datasetVersion ?? '—'}</strong><span>{coverage?.datasetVersion ? '可复现版本' : '覆盖未完整，无法固定版本'}</span></div></article>
      <article className="metric-card"><span className="metric-icon green"><HardDriveDownload size={17} /></span><div><small>LATEST BAR</small><strong>{coverage?.dataCutoff ? new Date(coverage.dataCutoff).toUTCString().slice(5, 22) : '—'}</strong><span>data cutoff</span></div></article>
      <article className="metric-card"><span className="metric-icon"><Database size={17} /></span><div><small>COMPLETE SYMBOLS</small><strong>{coverage ? `${completeCount}/${rows.length}` : '—'}</strong><span>{worst ? `worst ${worst.symbol} ${pct(worst.coverageRatio)}` : 'waiting'}</span></div></article>
    </section>

    {lastBackfill && <section className="pool-explainer" style={{ borderColor: badSymbols.length ? 'rgba(229,138,121,.4)' : 'rgba(68,227,174,.25)' }}>
      <HardDriveDownload size={15} />
      <span>上次回补结果：<b>candles {lastBackfill.candlesSaved}</b> · <b>funding {lastBackfill.fundingSaved}</b> · completed <b>{lastBackfill.completed}/{lastBackfill.requested}</b> · failed <b>{lastBackfill.failed}</b>
        {badSymbols.length > 0 && <> · 失败：{badSymbols.slice(0, 5).map((r) => `${r.symbol}(${r.error})`).join(', ')}{badSymbols.length > 5 ? ` 等 ${badSymbols.length} 个` : ''}</>}
        {lastBackfill.failed > 0 ? ' — 部分失败' : ' — 完成'}</span>
    </section>}

    <section className="content-panel">
      <div className="section-heading"><div><span className="eyebrow">COVERAGE BY SYMBOL</span><h2>覆盖明细</h2></div><div className="heading-meta"><span><i className="live-dot" /> {rows.length} symbols · 目标 {coverage ? `${Math.round((coverage.requestedEnd - coverage.requestedStart) / 24 / 3_600_000)} 天` : '—'}</span><span>requested {coverage ? `${time(coverage.requestedStart)} → ${time(coverage.requestedEnd)}` : '—'}</span></div></div>
      <div className="table-wrap">
        {rows.length === 0 && <div className="empty-state"><Database size={15} /> 没有行情数据，请先运行 BACKFILL</div>}
        {rows.length > 0 && <table className="data-table"><thead><tr><th className="align-left">SYMBOL</th><th>ROWS</th><th>COVERAGE</th><th>GAPS</th><th>EARLIEST</th><th>LATEST</th></tr></thead><tbody>
          {[...rows].sort((a, b) => a.symbol.localeCompare(b.symbol)).map((row, index) => {
            const ratio = row.expectedBars > 0 ? row.coverageRatio : 0;
            const tone = row.gapCount === 0 ? 'good' : ratio > 0.5 ? 'amber' : 'bad';
            return <tr key={row.symbol}>
              <td className="align-left"><span className="pair-name"><strong>{row.symbol}</strong><small>rank {index + 1} · {row.expectedBars} bars expected</small></span></td>
              <td><span className="strong-number">{row.presentBars.toLocaleString()}</span></td>
              <td><span className={`score-pill ${tone === 'good' ? 'good' : ''}`}>{pct(ratio)}</span></td>
              <td>{row.gapCount === 0 ? <span className="text-button" style={{ color: 'var(--green)' }}>完整</span> : <span className="amber-text">{gapText(row)}</span>}</td>
              <td className="muted-number">{row.earliestTimestamp ? time(row.earliestTimestamp) : '—'}</td>
              <td className="muted-number">{row.latestTimestamp ? time(row.latestTimestamp) : '—'}</td>
            </tr>;
          })}
        </tbody></table>}
      </div>
    </section>
  </div>;
}
