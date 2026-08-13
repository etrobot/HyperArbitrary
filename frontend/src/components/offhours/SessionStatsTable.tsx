import type { OffHoursSessionStat, OffHoursSessionStatus, OffHoursSymbolSummary } from '../../../../shared/types';
import { number, percent } from '../../lib/format';

const STATUS_LABELS: Record<OffHoursSessionStatus, string> = {
  ok: '可用',
  no_reference: '缺参照价',
  no_bars: '无行情',
  insufficient_bars: '行情不足',
  reference_mismatch: '参照价错配',
};

const STATUS_TONES: Record<OffHoursSessionStatus, string> = {
  ok: 'text-accent-emerald',
  no_reference: 'text-muted',
  no_bars: 'text-muted',
  insufficient_bars: 'text-accent-amber',
  reference_mismatch: 'text-accent-rose',
};

function signedTone(value: number | null): string {
  if (value === null) return 'text-muted-soft';
  return value > 0 ? 'text-accent-emerald' : value < 0 ? 'text-accent-rose' : 'text-muted';
}

export function SymbolSummaryTable({ rows, selected, onSelect }: {
  rows: OffHoursSymbolSummary[];
  selected: string | null;
  onSelect: (symbol: string) => void;
}) {
  if (!rows.length) return <div className="empty-state">还没有结果，先选择标的并运行分析。</div>;
  return <div className="overflow-x-auto">
    <table className="data-table min-w-[1080px]">
      <thead><tr>
        <th className="align-left">标的</th>
        <th title="状态为「可用」的休市段数 / 总休市段数">可用段</th>
        <th title="每段最大绝对偏离的均值">偏离均值</th>
        <th title="每段最大绝对偏离的中位数">中位数</th>
        <th title="每段最大绝对偏离的 90 分位">P90</th>
        <th title="偏离增量标准差按 5m 年化">年化波动</th>
        <th title="触及开仓阈值的段数占可用段比例">触发率</th>
        <th title="触发后在窗口结束前回到平仓阈值以内的比例">回归率</th>
        <th title="次日开盘相对参照价的跳空幅度均值（绝对值）">开盘 gap</th>
        <th title="corr(窗口末端残余偏离, 次日开盘 gap)：接近 1 说明休市偏离是提前定价而非错价">gap 相关</th>
        <th>交易</th>
        <th title="含动态对冲">策略盈亏</th>
        <th title="同信号但完全不对冲">无对冲盈亏</th>
      </tr></thead>
      <tbody>{rows.map((row) => <tr
        key={row.symbol}
        onClick={() => onSelect(row.symbol)}
        className={`cursor-pointer ${selected === row.symbol ? 'bg-primary-soft' : 'hover:bg-surface-elevated/40'}`}
      >
        <td className="align-left"><strong className="text-ink font-medium font-mono">{row.ticker}</strong></td>
        <td className="mono">{row.usableSessionCount}/{row.sessionCount}</td>
        <td className="mono strong-number">{number(row.meanMaxAbsDeviationPct)}%</td>
        <td className="mono">{number(row.medianMaxAbsDeviationPct)}%</td>
        <td className="mono">{number(row.p90MaxAbsDeviationPct)}%</td>
        <td className="mono">{number(row.meanAnnualizedVolPct, 0)}%</td>
        <td className="mono">{row.triggerRate === null ? '—' : `${(row.triggerRate * 100).toFixed(0)}%`}</td>
        <td className="mono">{row.revertRate === null ? '—' : `${(row.revertRate * 100).toFixed(0)}%`}</td>
        <td className="mono">{number(row.meanAbsNextOpenGapPct)}%</td>
        <td className="mono">{number(row.gapCorrelation)}</td>
        <td className="mono">{row.strategy.tradeCount}</td>
        <td className={`mono ${signedTone(row.strategy.totalPnl)}`}>{number(row.strategy.totalPnl)}</td>
        <td className={`mono ${signedTone(row.noHedgeStrategy.totalPnl)}`}>{number(row.noHedgeStrategy.totalPnl)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function SessionStatsTable({ rows, onSelect, selected }: {
  rows: OffHoursSessionStat[];
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  if (!rows.length) return <div className="empty-state">该标的没有休市段。</div>;
  return <div className="overflow-x-auto">
    <table className="data-table min-w-[1080px]">
      <thead><tr>
        <th className="align-left">休市段</th>
        <th>状态</th>
        <th>参照价</th>
        <th title="窗口内实际 bar 数 / 应有 bar 数">覆盖</th>
        <th title="偏离路径最高点">最高偏离</th>
        <th title="偏离路径最低点">最低偏离</th>
        <th title="偏离绝对值的峰值">峰值</th>
        <th title="偏离增量标准差按 5m 年化">年化波动</th>
        <th title="触发开仓阈值后偏离在该方向上继续扩大的极值">触发后延伸</th>
        <th title="配置窗口最后一根 bar 的偏离">残余偏离</th>
        <th title="次日开盘相对参照价">开盘 gap</th>
        <th title="残余偏离 − 开盘 gap：绝对值越大越像错价">未兑现</th>
        <th title="HL 收盘时刻价格与正股收盘价的差">参照差</th>
      </tr></thead>
      <tbody>{rows.map((row) => {
        const key = `${row.symbol}|${row.sessionDate}`;
        return <tr
          key={key}
          onClick={() => onSelect(key)}
          className={`cursor-pointer ${selected === key ? 'bg-primary-soft' : 'hover:bg-surface-elevated/40'}`}
        >
          <td className="align-left mono text-ink">{row.sessionDate} → {row.nextTradeDate.slice(5)}</td>
          <td className={`mono ${STATUS_TONES[row.status]}`}>{STATUS_LABELS[row.status]}</td>
          <td className="mono">{number(row.referencePrice)}</td>
          <td className="mono">{row.barCount}/{row.expectedBars}</td>
          <td className={`mono ${signedTone(row.maxDeviationPct)}`}>{percent(row.maxDeviationPct, 2, true)}</td>
          <td className={`mono ${signedTone(row.minDeviationPct)}`}>{percent(row.minDeviationPct, 2, true)}</td>
          <td className="mono strong-number">{number(row.maxAbsDeviationPct)}%</td>
          <td className="mono">{number(row.annualizedVolPct, 0)}%</td>
          <td className="mono">{row.triggered ? `${number(row.maxAdverseExcursionPct)}%` : '—'}</td>
          <td className={`mono ${signedTone(row.terminalDeviationPct)}`}>{percent(row.terminalDeviationPct, 2, true)}</td>
          <td className={`mono ${signedTone(row.nextOpenGapPct)}`}>{percent(row.nextOpenGapPct, 2, true)}</td>
          <td className="mono">{percent(row.unrealizedGapPct, 2, true)}</td>
          <td className="mono muted-number">{percent(row.referenceMismatchPct, 3, true)}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
