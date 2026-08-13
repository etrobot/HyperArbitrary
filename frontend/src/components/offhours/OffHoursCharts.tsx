import { useEffect, useState } from 'react';
import {
  CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer,
  Scatter, ScatterChart, Tooltip, XAxis, YAxis, ZAxis,
} from 'recharts';
import type { CandleBar, OffHoursResult, OffHoursSessionStat } from '../../../../shared/types';
import { fetchCandleRange } from '../../lib/api';
import { money, number } from '../../lib/format';

const AXIS_TICK = { fill: '#6d7c76', fontSize: 10 };
const GRID = '#1b2b26';
const HEDGED = '#44e3ae';
const NO_HEDGE = '#6d7c76';

/**
 * 休市偏离的权益变动只有零点几个百分点，`$100K` 这种量级刻度会把整条曲线的
 * 刻度压成同一个标签。这里按整美元带千分位显示，让刻度真正区分得开。
 */
function axisEquity(value: number): string {
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

function axisPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

/** Recharts 的 formatter 值类型是 `ValueType | undefined`，统一在这里收敛成数字。 */
function numericValue(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function Panel({ title, meta, children }: { title: string; meta?: string; children: React.ReactNode }) {
  return <section className="border border-hairline bg-surface-card rounded-xl overflow-hidden min-w-0">
    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 border-b border-hairline">
      <span className="eyebrow">{title}</span>
      {meta && <span className="text-muted-soft text-[10px] font-mono text-right">{meta}</span>}
    </div>
    <div className="p-2">{children}</div>
  </section>;
}

/** 权益曲线：带动态对冲 vs 同信号完全不对冲。 */
export function EquityChart({ result }: { result: OffHoursResult }) {
  const data = result.equity.map((point) => ({
    ...point,
    axisLabel: point.sessionDate.slice(5),
  }));
  const delta = result.portfolio.totalPnl - result.noHedgePortfolio.totalPnl;
  return <Panel
    title="EQUITY · 对冲 vs 无对冲"
    meta={`动态对冲相对无对冲 ${delta >= 0 ? '+' : ''}${money(delta)}`}
  >
    <div className="h-[220px]">
      {data.length > 1 ? <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 10, right: 14, left: 4, bottom: 0 }}>
          <CartesianGrid stroke={GRID} vertical={false} />
          <XAxis dataKey="axisLabel" tick={AXIS_TICK} axisLine={false} tickLine={false} minTickGap={24} />
          <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={72} domain={['auto', 'auto']} tickFormatter={axisEquity} />
          <Tooltip
            contentStyle={{ background: '#121212', border: '1px solid #2a2a2a', borderRadius: 8, fontSize: 11 }}
            labelStyle={{ color: '#888888' }}
            formatter={(value, name) => [money(numericValue(value) ?? 0), name === 'equity' ? '含对冲' : '无对冲']}
          />
          <ReferenceLine y={result.config.initialCapital} stroke="#3a3a3a" strokeDasharray="4 4" />
          <Line type="monotone" dataKey="equity" stroke={HEDGED} strokeWidth={2} dot={false} isAnimationActive={false} />
          <Line type="monotone" dataKey="noHedgeEquity" stroke={NO_HEDGE} strokeWidth={1.5} strokeDasharray="4 3" dot={false} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer> : <div className="chart-empty h-[220px]">休市段不足，无法绘制权益曲线。</div>}
    </div>
  </Panel>;
}

/**
 * 残余偏离 vs 次日开盘 gap 散点。点落在对角线上说明休市偏离在开盘被兑现
 * （提前定价），落在横轴附近才说明是可以回归套利的错价。
 */
export function GapScatterChart({ sessions }: { sessions: OffHoursSessionStat[] }) {
  const points = sessions
    .filter((session) => session.status === 'ok' && session.terminalDeviationPct !== null && session.nextOpenGapPct !== null)
    .map((session) => ({
      x: session.terminalDeviationPct!,
      y: session.nextOpenGapPct!,
      ticker: session.ticker,
      sessionDate: session.sessionDate,
    }));
  const bound = Math.max(1, ...points.map((point) => Math.max(Math.abs(point.x), Math.abs(point.y)))) * 1.1;
  return <Panel title="残余偏离 vs 开盘 GAP" meta={`${points.length} 段 · 对角线 = 偏离被开盘完全兑现`}>
    <div className="h-[220px]">
      {points.length ? <ResponsiveContainer width="100%" height="100%">
        <ScatterChart margin={{ top: 10, right: 14, left: 4, bottom: 4 }}>
          <CartesianGrid stroke={GRID} />
          <XAxis type="number" dataKey="x" name="残余偏离" tick={AXIS_TICK} axisLine={false} tickLine={false} domain={[-bound, bound]} tickFormatter={axisPercent} />
          <YAxis type="number" dataKey="y" name="开盘 gap" tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} domain={[-bound, bound]} tickFormatter={axisPercent} />
          <ZAxis range={[36, 36]} />
          <Tooltip
            cursor={{ strokeDasharray: '3 3', stroke: '#3a3a3a' }}
            content={({ payload }) => {
              const point = payload?.[0]?.payload as { ticker: string; sessionDate: string; x: number; y: number } | undefined;
              if (!point) return null;
              return <div className="px-2 py-1.5 border border-hairline bg-surface-soft rounded-md text-[11px] font-mono text-body">
                <div className="text-ink">{point.ticker} · {point.sessionDate}</div>
                <div>残余偏离 {point.x.toFixed(2)}%</div>
                <div>开盘 gap {point.y.toFixed(2)}%</div>
              </div>;
            }}
          />
          <ReferenceLine segment={[{ x: -bound, y: -bound }, { x: bound, y: bound }]} stroke="#3a3a3a" strokeDasharray="4 4" />
          <ReferenceLine y={0} stroke="#2a2a2a" />
          <ReferenceLine x={0} stroke="#2a2a2a" />
          <Scatter data={points} fill={HEDGED} fillOpacity={0.7} isAnimationActive={false} />
        </ScatterChart>
      </ResponsiveContainer> : <div className="chart-empty h-[220px]">没有可用休市段。</div>}
    </div>
  </Panel>;
}

/** 选中休市段的偏离路径，叠加开仓 / 平仓阈值。 */
export function SessionPathChart({ session, config }: {
  session: OffHoursSessionStat | null;
  config: OffHoursResult['config'];
}) {
  const [bars, setBars] = useState<CandleBar[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!session || session.referencePrice === null) { setBars([]); return; }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetchCandleRange(session.symbol, session.windowStart, session.windowEnd)
      .then((rows) => { if (!cancelled) setBars(rows); })
      .catch((caught: unknown) => { if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [session?.symbol, session?.windowStart, session?.windowEnd, session?.referencePrice]);

  const reference = session?.referencePrice ?? null;
  const data = reference === null ? [] : bars.map((bar) => ({
    timestamp: bar.timestamp,
    deviation: ((bar.close - reference) / reference) * 100,
    axisLabel: new Date(bar.timestamp).toLocaleString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
  }));
  const entry = config.entryDeviation * 100;
  const exit = config.exitDeviation * 100;

  return <Panel
    title="偏离路径"
    meta={session ? `${session.ticker} · ${session.sessionDate} → ${session.nextTradeDate} · 参照价 ${number(session.referencePrice)}` : '点击下方任意休市段'}
  >
    <div className="h-[220px]">
      {!session ? <div className="chart-empty h-[220px]">在下面的逐段表里点一行，查看那一段的偏离走势。</div>
        : loading ? <div className="chart-empty h-[220px]">加载中…</div>
          : error ? <div className="chart-empty h-[220px] text-accent-rose">{error}</div>
            : data.length > 1 ? <ResponsiveContainer width="100%" height="100%">
              <LineChart data={data} margin={{ top: 10, right: 14, left: 4, bottom: 0 }}>
                <CartesianGrid stroke={GRID} vertical={false} />
                <XAxis dataKey="axisLabel" tick={AXIS_TICK} axisLine={false} tickLine={false} minTickGap={40} />
                <YAxis tick={AXIS_TICK} axisLine={false} tickLine={false} width={52} domain={['auto', 'auto']} tickFormatter={axisPercent} />
                <Tooltip
                  contentStyle={{ background: '#121212', border: '1px solid #2a2a2a', borderRadius: 8, fontSize: 11 }}
                  labelStyle={{ color: '#888888' }}
                  formatter={(value) => [`${(numericValue(value) ?? 0).toFixed(2)}%`, '偏离']}
                />
                <ReferenceLine y={0} stroke="#3a3a3a" />
                <ReferenceLine y={entry} stroke="#ef4444" strokeDasharray="4 4" />
                <ReferenceLine y={-entry} stroke="#ef4444" strokeDasharray="4 4" />
                <ReferenceLine y={exit} stroke="#3b82f6" strokeDasharray="2 4" />
                <ReferenceLine y={-exit} stroke="#3b82f6" strokeDasharray="2 4" />
                {session.nextOpenGapPct !== null && <ReferenceLine y={session.nextOpenGapPct} stroke="#f59e0b" strokeDasharray="6 3" />}
                <Line type="monotone" dataKey="deviation" stroke={HEDGED} strokeWidth={1.8} dot={false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer> : <div className="chart-empty h-[220px]">该段没有足够的 5m 行情。</div>}
    </div>
    {session && <div className="flex flex-wrap gap-3 px-1 pt-1 text-muted-soft text-[10px] font-mono">
      <span><i className="inline-block w-2.5 h-px mr-1 align-middle bg-accent-rose" /> 开仓阈值 ±{entry.toFixed(2)}%</span>
      <span><i className="inline-block w-2.5 h-px mr-1 align-middle bg-accent-blue" /> 平仓阈值 ±{exit.toFixed(2)}%</span>
      <span><i className="inline-block w-2.5 h-px mr-1 align-middle bg-accent-amber" /> 次日开盘 gap</span>
    </div>}
  </Panel>;
}
