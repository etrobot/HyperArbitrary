import { HardDriveDownload, X } from 'lucide-react';
import type { BackfillRun } from '../../../../shared/types';

interface Props {
  run: BackfillRun | null;
  onCancel: () => void;
}

export function BackfillProgressBar({ run, onCancel }: Props) {
  if (!run || run.status !== 'running') return null;
  const total = run.symbols?.length ?? run.result?.requested ?? 0;
  const done = run.result?.results?.filter((r) => r.symbol).length ?? 0;
  const failed = run.result?.failed ?? 0;
  const pct = Math.round(run.progress * 100);
  const candles = run.result?.candlesSaved ?? 0;
  const funding = run.result?.fundingSaved ?? 0;
  return <div className="backfill-strip">
    <span className="backfill-icon"><HardDriveDownload size={14} /></span>
    <div className="backfill-info"><div className="backfill-title"><strong>正在增量补齐行情</strong><span>{done}/{total} 合约 · {pct}% · candles {candles.toLocaleString()} · funding {funding.toLocaleString()}{failed > 0 ? ` · ${failed} 失败` : ''}</span></div><div className="backfill-track"><i style={{ width: `${pct}%` }} /></div></div>
    <button className="icon-button" title="取消回补" onClick={onCancel}><X size={14} /></button>
  </div>;
}
