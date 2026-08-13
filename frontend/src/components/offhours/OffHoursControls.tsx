import { Moon, Play, RefreshCw, X } from 'lucide-react';
import { OFFHOURS_WINDOW_PRESETS } from '../../../../shared/constants';
import type { OffHoursConfig, OffHoursSymbolInfo } from '../../../../shared/types';
import { time } from '../../lib/format';

interface Props {
  catalog: OffHoursSymbolInfo[];
  config: OffHoursConfig;
  days: number;
  busy: boolean;
  disabled?: boolean;
  stage: string | null;
  progress: number;
  onConfigChange: (config: OffHoursConfig) => void;
  onDaysChange: (days: number) => void;
  onRun: () => void;
  onCancel: () => void;
}

type WindowPreset = keyof typeof OFFHOURS_WINDOW_PRESETS;

const WINDOW_LABELS: Record<WindowPreset, { label: string; detail: string }> = {
  full: { label: '完整休市段', detail: '16:00 → 次日 09:30 ET，含盘前盘后' },
  core_night: { label: '核心夜盘', detail: '20:00 → 次日 04:00 ET，正股完全停牌' },
};

function windowMode(startEt: string, endEt: string): OffHoursConfig['windowMode'] {
  if (startEt === OFFHOURS_WINDOW_PRESETS.full.startEt && endEt === OFFHOURS_WINDOW_PRESETS.full.endEt) return 'full';
  if (startEt === OFFHOURS_WINDOW_PRESETS.core_night.startEt && endEt === OFFHOURS_WINDOW_PRESETS.core_night.endEt) return 'core_night';
  return 'custom';
}

/** 百分比参数在界面上用「%」输入，内部一律存小数，避免两套口径混用。 */
function PercentField({ label, value, onChange, step = 0.5, title }: {
  label: string; value: number; onChange: (value: number) => void; step?: number; title?: string;
}) {
  return <label className="text-muted text-[11px] font-mono whitespace-nowrap" title={title}>
    {label}
    <input
      type="number"
      value={Number((value * 100).toFixed(4))}
      min={0}
      step={step}
      onChange={(event) => {
        const next = Number(event.target.value);
        if (Number.isFinite(next)) onChange(next / 100);
      }}
      className="w-16 ml-1 px-1 py-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono rounded-md"
    />
    <span className="ml-0.5 text-muted-soft">%</span>
  </label>;
}

function NumberField({ label, value, onChange, min = 0, step = 1, width = 'w-20', title }: {
  label: string; value: number; onChange: (value: number) => void; min?: number; step?: number; width?: string; title?: string;
}) {
  return <label className="text-muted text-[11px] font-mono whitespace-nowrap" title={title}>
    {label}
    <input
      type="number"
      value={value}
      min={min}
      step={step}
      onChange={(event) => {
        const next = Number(event.target.value);
        if (Number.isFinite(next)) onChange(next);
      }}
      className={`${width} ml-1 px-1 py-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono rounded-md`}
    />
  </label>;
}

function TimeField({ label, value, onChange, min, max, title }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  min: string;
  max: string;
  title: string;
}) {
  return <label className="text-muted text-[11px] font-mono whitespace-nowrap" title={title}>
    {label}
    <input
      type="time"
      value={value}
      min={min}
      max={max}
      step={300}
      onChange={(event) => {
        if (event.target.value) onChange(event.target.value);
      }}
      className="w-[92px] ml-1 px-1 py-1 border border-hairline bg-surface-elevated text-ink text-[11px] font-mono rounded-md"
    />
  </label>;
}

export function OffHoursControls({
  catalog, config, days, busy, stage, progress,
  disabled = false, onConfigChange, onDaysChange, onRun, onCancel,
}: Props) {
  const patch = (next: Partial<OffHoursConfig>) => onConfigChange({ ...config, ...next });
  const setWindow = (startEt: string, endEt: string) => patch({
    windowStartEt: startEt,
    windowEndEt: endEt,
    windowMode: windowMode(startEt, endEt),
  });

  return <section className="mt-3 border border-hairline bg-surface-card rounded-xl overflow-hidden min-[1120px]:mt-1.5">
    <div className="flex items-center justify-between gap-4 px-4 py-3 border-b border-hairline">
      <div>
        <span className="eyebrow"><Moon size={12} /> OFF-HOURS DEVIATION</span>
        <h2 className="mt-1 text-ink font-semibold text-sm">休市偏离与双向对冲策略</h2>
      </div>
      <div className="flex items-center gap-2">
        <NumberField label="回看天数" value={days} onChange={onDaysChange} min={2} step={1} width="w-14" title="Hyperliquid 官方只保留最近约 17-20 天的 5m bar" />
        {busy
          ? <button className="subtle-button" onClick={onCancel}><X size={13} /> {stage ?? '执行中'} {Math.round(progress * 100)}%</button>
          : <button className="primary-button" onClick={onRun} disabled={!catalog.length || disabled}><Play size={14} /> RUN ANALYSIS</button>}
      </div>
    </div>

    <div className="px-4 py-3 border-b border-hairline">
      <div className="flex items-center justify-between gap-3 mb-2">
        <span className="text-muted-soft text-[10px] font-mono tracking-[.09em]">固定标的池（{catalog.length}）</span>
        <span className="text-muted-soft text-[10px] font-mono">灰色表示本地 5m 行情或正股日 K 不足，任务会先自动回补</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {catalog.map((item) => {
          const ready = item.barCount > 0 && item.stockDayCount > 0;
          return <span
            key={item.symbol}
            title={`${item.quoteCode} · 5m bars ${item.barCount} · 日 K ${item.stockDayCount} 根 · 最新 ${item.latestTradeDate ?? '—'}`}
            className={`px-2 py-1 border text-[11px] font-mono rounded-md ${
              ready
                ? 'border-primary-border bg-primary-soft text-primary'
                : 'border-hairline bg-surface-soft text-muted-soft'
            }`}
          >{item.ticker}</span>;
        })}
      </div>
    </div>

    <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 px-4 py-3">
      <div className="segmented" role="tablist" aria-label="休市窗口">
        {(Object.keys(WINDOW_LABELS) as WindowPreset[]).map((mode) => <button
          key={mode}
          type="button"
          role="tab"
          aria-selected={config.windowMode === mode}
          title={WINDOW_LABELS[mode].detail}
          className={config.windowMode === mode ? 'selected' : ''}
          onClick={() => setWindow(OFFHOURS_WINDOW_PRESETS[mode].startEt, OFFHOURS_WINDOW_PRESETS[mode].endEt)}
        >{WINDOW_LABELS[mode].label}</button>)}
      </div>

      <div className="inline-flex items-center gap-1.5 px-2 py-1 border border-hairline bg-surface-soft rounded-lg">
        <TimeField
          label="起始"
          value={config.windowStartEt}
          min="16:00"
          max="23:55"
          onChange={(value) => setWindow(value, config.windowEndEt)}
          title="参照价所属交易日的美东时间；可选择 16:00 后的盘后时段"
        />
        <span className="text-muted-soft text-[10px] font-mono">→ 次交易日</span>
        <TimeField
          label="结束"
          value={config.windowEndEt}
          min="00:00"
          max="09:30"
          onChange={(value) => setWindow(config.windowStartEt, value)}
          title="下一交易日的美东时间；可覆盖 04:00–09:30 盘前时段"
        />
        <span className="text-muted-soft text-[10px] font-mono">ET{config.windowMode === 'custom' ? ' · 自定义' : ''}</span>
      </div>

      <div className="segmented" role="tablist" aria-label="参照价">
        <button type="button" role="tab" aria-selected={config.referenceMode === 'stock_close'} className={config.referenceMode === 'stock_close' ? 'selected' : ''} onClick={() => patch({ referenceMode: 'stock_close' })} title="正股当日收盘价">正股收盘价</button>
        <button type="button" role="tab" aria-selected={config.referenceMode === 'hl_session_close'} className={config.referenceMode === 'hl_session_close' ? 'selected' : ''} onClick={() => patch({ referenceMode: 'hl_session_close' })} title="HL 在收盘时刻自身的价格，消除映射误差">HL 收盘时价</button>
      </div>

      <PercentField label="开仓偏离" value={config.entryDeviation} onChange={(value) => patch({ entryDeviation: value })} title="|偏离| 达到该值开核心仓" />
      <PercentField label="平仓偏离" value={config.exitDeviation} onChange={(value) => patch({ exitDeviation: value })} step={0.25} title="偏离回到该值以内全平" />
      <PercentField label="对冲步长" value={config.hedgeStep} onChange={(value) => patch({ hedgeStep: value })} step={0.25} title="相对上次对冲价每移动该幅度触发一次对冲" />
      <PercentField label="单次对冲" value={config.hedgeFraction} onChange={(value) => patch({ hedgeFraction: value })} step={5} title="每次对冲的规模占核心仓比例" />
      <PercentField label="对冲上限" value={config.maxHedgeRatio} onChange={(value) => patch({ maxHedgeRatio: value })} step={5} title="对冲仓最多覆盖核心仓的比例" />
      <NumberField label="核心仓名义 $" value={config.maxCoreNotional} onChange={(value) => patch({ maxCoreNotional: value })} step={1000} />
      <NumberField label="总敞口上限 $" value={config.maxNotional} onChange={(value) => patch({ maxNotional: value })} step={1000} />
      <NumberField label="最大持仓" value={config.maxPositions} onChange={(value) => patch({ maxPositions: Math.round(value) })} min={1} step={1} width="w-14" title="每个 5m 截面只选评分最高的前 N 个可交易信号" />
      <PercentField label="组合毛敞口" value={config.grossNotionalPct} onChange={(value) => patch({ grossNotionalPct: value })} step={10} title="所有开放仓位及潜在对冲的预留敞口上限，占初始资金比例" />
      <PercentField label="止盈" value={config.takeProfit} onChange={(value) => patch({ takeProfit: value })} step={0.25} title="核心仓方向收益达到该值平仓" />
      <PercentField label="止损" value={config.stopLoss} onChange={(value) => patch({ stopLoss: value })} step={0.25} title="核心仓方向亏损达到该值平仓" />
      <NumberField label="最长持有 bars" value={config.maxHoldBars} onChange={(value) => patch({ maxHoldBars: Math.round(value) })} min={1} step={12} width="w-16" title="1 bar = 5 分钟；默认 48 bars = 4 小时" />
      <PercentField label="安全边际" value={config.minExpectedEdge} onChange={(value) => patch({ minExpectedEdge: value })} step={0.05} title="预期边际需覆盖往返成本后仍高于该值才开仓" />
      <NumberField label="滑点 bp" value={config.slippageBps} onChange={(value) => patch({ slippageBps: value })} step={1} width="w-14" title="历史数据无法复原盘口深度与 spread，用固定滑点代偿" />
      <NumberField label="初始资金 $" value={config.initialCapital} onChange={(value) => patch({ initialCapital: value })} step={10000} width="w-24" />
    </div>

    <div className="flex items-start gap-2 px-4 py-2 border-t border-hairline bg-surface-soft/50 text-muted-soft text-[11px] leading-relaxed">
      <RefreshCw size={13} className="shrink-0 mt-0.5" />
      <span>
        参照价来自腾讯美股日 K（收盘价），交易窗口按美东时钟配置；起点属于前一交易日，终点属于下一交易日，
        因而可自由纳入盘后与盘前时段，假日与周末仍自动合并。每根 5m bar 对候选做截面评分，只持有前 N 个，
        并受共享毛敞口、止盈、止损与最长持有周期约束；窗口最后一根 bar 兜底强制平仓。
        伪代码里的盘口深度与 spread 过滤在历史数据中不可复原，由滑点参数代偿。
        {catalog.length ? ` 目录最近更新 ${time(Date.now())}。` : ''}
      </span>
    </div>
  </section>;
}
