import type { ReactNode } from 'react';
import { Play, Settings2, X } from 'lucide-react';
import type { JointOptimizationBudgetEstimate, JointOptimizationStage, MarketUniverseFallbackPolicy, MarketUniverseMode } from '../../../../shared/types';
import { BARS_PER_DAY, BARS_PER_HOUR } from '../../../../shared/constants';

export const RESEARCH_AXIS_OPTIONS = [
  { key: 'lookbackBars', label: '回看窗口', unit: '天', scale: BARS_PER_DAY },
  { key: 'maxLagBars', label: '最大滞后', unit: '小时', scale: BARS_PER_HOUR },
  { key: 'minOverlapBars', label: '最小重叠', unit: '天', scale: BARS_PER_DAY },
  { key: 'fdrQ', label: 'FDR q', unit: '', scale: 1 },
  { key: 'permutations', label: '置换次数', unit: '', scale: 1 },
  { key: 'maxPairs', label: '最大配对数', unit: '', scale: 1 },
  { key: 'minLagEdge', label: '研究 minLagEdge', unit: '', scale: 1 },
] as const;

export const TRADE_AXIS_OPTIONS = [
  { key: 'positionPct', label: '仓位比例' },
  { key: 'maxPositions', label: '最大持仓数' },
  { key: 'signalZ', label: '信号阈值 Z' },
  { key: 'takeProfitSigmaMult', label: '止盈 σ 倍' },
  { key: 'stopLossSigmaMult', label: '止损 σ 倍' },
  { key: 'maxHoldBars', label: '最大持仓' },
  { key: 'costFloorMultiple', label: '成本地板倍数' },
  { key: 'leverage', label: '杠杆' },
] as const;

export interface JointPanelConfig {
  mode: 'joint' | 'trade_only';
  preset: 'quick' | 'standard' | 'deep';
  innerFolds: number;
  minValidFolds: number;
  costScenariosBps: number[];
  seed: number;
  enabledResearchAxes: string[];
  enabledTradeAxes: string[];
}

interface Props {
  config: JointPanelConfig;
  onChange: (config: JointPanelConfig) => void;
  estimate: JointOptimizationBudgetEstimate | null;
  running: boolean;
  progress: number;
  stage: JointOptimizationStage | null;
  elapsedSec: number | null;
  startDate: string;
  endDate: string;
  marketUniverseMode: MarketUniverseMode;
  fallbackPolicy: MarketUniverseFallbackPolicy;
  onStartDateChange: (value: string) => void;
  onEndDateChange: (value: string) => void;
  onUniverseModeChange: (value: MarketUniverseMode) => void;
  onFallbackPolicyChange: (value: MarketUniverseFallbackPolicy) => void;
  onStart: () => void;
  onCancel: () => void;
}

function SettingRow({ label, code, unit, children }: { label: string; code: string; unit?: string; children: ReactNode }) {
  return <label className="sidebar-setting-row">
    <span><b>{label}</b><small>{code}</small></span>
    <span className="sidebar-setting-control">{children}{unit && <i>{unit}</i>}</span>
  </label>;
}

const STAGE_LABELS: Partial<Record<string, string>> = {
  queued: '排队中',
  validating: '校验配置',
  preparing_data: '准备数据',
  sampling_research: '生成研究候选',
  screening_research: '廉价筛选研究配置',
  optimizing_trades: '交易参数内层优化',
  stress_testing: '成本压力测试',
  sensitivity: '敏感度分析',
  final_holdout: '最终测试窗',
  persisting: '写入结果',
  completed: '完成',
  failed: '失败',
  cancelled: '已取消',
};

function toggleKey(list: string[], key: string): string[] {
  return list.includes(key) ? list.filter((item) => item !== key) : [...list, key];
}

export function OptimizationPanel({
  config, onChange, estimate, running, progress, stage, elapsedSec,
  startDate, endDate, marketUniverseMode, fallbackPolicy,
  onStartDateChange, onEndDateChange, onUniverseModeChange, onFallbackPolicyChange,
  onStart, onCancel,
}: Props) {
  const set = (patch: Partial<JointPanelConfig>) => onChange({ ...config, ...patch });
  const toggleCostBps = (bps: number) => {
    const next = config.costScenariosBps.includes(bps)
      ? config.costScenariosBps.filter((v) => v !== bps)
      : [...config.costScenariosBps, bps].sort((a, b) => a - b);
    set({ costScenariosBps: next });
  };
  const safeStartDate = /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? startDate : '';
  const safeEndDate = /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? endDate : '';

  return <section className="border-t border-hairline p-3.5">
    <div className="mb-3">
      <span className="eyebrow"><Settings2 size={13} /> JOINT OPTIMIZATION</span>
      <h2 className="mt-1 text-ink font-semibold text-sm">联合参数优化</h2>
      <p className="mt-1.5 text-muted text-[10px] leading-relaxed">外层搜索研究参数、内层搜索交易参数；启动时优先复用本地日 K/5m 缓存，只补缺口，并用最近一个已收盘 UTC 日的成交额选市场池。默认需约 17 天 5m 历史；下载归档目前是 1h 数据，不能替代 5m lookback。</p>
    </div>

    <div className="sidebar-setting-table">
      <SettingRow label="开始日期" code="START DATE" unit="UTC"><input type="date" value={safeStartDate} onChange={(event) => onStartDateChange(event.target.value)} /></SettingRow>
      <SettingRow label="结束日期" code="END DATE" unit="UTC"><input type="date" value={safeEndDate} onChange={(event) => onEndDateChange(event.target.value)} /></SettingRow>
      <SettingRow label="历史市场池" code="MARKET UNIVERSE"><select value={marketUniverseMode === 'current_top50' ? 'daily_candle_notional' : marketUniverseMode} onChange={(event) => onUniverseModeChange(event.target.value as MarketUniverseMode)}><option value="daily_candle_notional">历史日线成交额估算</option><option value="recorded_snapshot">已记录市场快照</option><option value="official_asset_ctx_archive">官方历史归档</option></select></SettingRow>
      <SettingRow label="数据缺失策略" code="FALLBACK POLICY"><select value={fallbackPolicy} onChange={(event) => onFallbackPolicyChange(event.target.value as MarketUniverseFallbackPolicy)}><option value="strict">严格：缺失即跳过</option><option value="best_available">尽可能降级并提示</option></select></SettingRow>
      <SettingRow label="预算档位" code="BUDGET">
        <select value={config.preset} onChange={(event) => set({ preset: event.target.value as JointPanelConfig['preset'] })}>
          <option value="quick">快速（UI 冒烟）</option>
          <option value="standard">标准（默认）</option>
          <option value="deep">深度（离线研究）</option>
        </select>
      </SettingRow>
      <SettingRow label="内层折数" code="INNER FOLDS" unit="折"><input type="number" min={2} max={6} step={1} value={config.innerFolds} onChange={(event) => set({ innerFolds: Math.max(2, Math.trunc(Number(event.target.value) || 3)) })} /></SettingRow>
      <SettingRow label="最低有效折" code="MIN FOLDS" unit="折"><input type="number" min={1} max={6} step={1} value={config.minValidFolds} onChange={(event) => set({ minValidFolds: Math.max(1, Math.trunc(Number(event.target.value) || 2)) })} /></SettingRow>
      <SettingRow label="随机种子" code="SEED"><input type="number" step={1} value={config.seed} onChange={(event) => set({ seed: Math.trunc(Number(event.target.value) || 7) })} /></SettingRow>
      <SettingRow label="成本压力" code="SLIPPAGE BPS">
        <span className="inline-flex gap-1.5">
          {[0, 2, 5].map((bps) => <button key={bps} type="button" onClick={() => toggleCostBps(bps)} className={`px-2 py-0.5 text-[10px] font-mono rounded border ${config.costScenariosBps.includes(bps) ? 'border-primary text-primary bg-primary/10' : 'border-hairline text-muted'}`}>{bps}</button>)}
        </span>
      </SettingRow>
    </div>

    <details className="mt-3 rounded-lg border border-hairline bg-surface-card p-2.5" open={config.mode === 'joint'}>
      <summary className="cursor-pointer text-[11px] font-mono text-muted">研究参数轴（{config.enabledResearchAxes.length}/{RESEARCH_AXIS_OPTIONS.length}）</summary>
      <div className="mt-2 grid grid-cols-1 gap-1.5">
        {RESEARCH_AXIS_OPTIONS.map((axis) => <label key={axis.key} className="flex items-center gap-2 text-[10px] text-ink">
          <input type="checkbox" checked={config.enabledResearchAxes.includes(axis.key)} onChange={() => set({ enabledResearchAxes: toggleKey(config.enabledResearchAxes, axis.key) })} />
          <span>{axis.label}</span><code className="text-muted">{axis.key}</code>
        </label>)}
      </div>
    </details>

    <details className="mt-2 rounded-lg border border-hairline bg-surface-card p-2.5">
      <summary className="cursor-pointer text-[11px] font-mono text-muted">交易参数轴（{config.enabledTradeAxes.length}/{TRADE_AXIS_OPTIONS.length}）</summary>
      <div className="mt-2 grid grid-cols-1 gap-1.5">
        {TRADE_AXIS_OPTIONS.map((axis) => <label key={axis.key} className="flex items-center gap-2 text-[10px] text-ink">
          <input type="checkbox" checked={config.enabledTradeAxes.includes(axis.key)} onChange={() => set({ enabledTradeAxes: toggleKey(config.enabledTradeAxes, axis.key) })} />
          <span>{axis.label}</span><code className="text-muted">{axis.key}</code>
        </label>)}
      </div>
    </details>

    {estimate && <div className="mt-3 rounded-lg border border-hairline bg-surface-card p-2.5 text-[10px] font-mono text-muted leading-relaxed">
      <div>研究候选 <b className="text-ink">{estimate.maxResearchCandidates}</b> · 入围 <b className="text-ink">{estimate.shortlistedCandidates}</b></div>
      <div>每候选交易 trials <b className="text-ink">{estimate.tradeTrialsPerCandidate}</b> × {estimate.innerFolds} 折 × {estimate.costScenarios} 成本场景</div>
      <div>预计回测 <b className="text-ink">{estimate.estimatedBacktests}</b> 次{estimate.allowed ? '' : <span className="text-accent-rose"> · 超出服务端上限</span>}</div>
    </div>}

    {estimate && !estimate.allowed && <div className="mt-2 text-[10px] text-accent-rose font-mono">{estimate.reason ?? '预算超出服务端上限'}</div>}
    {!estimate && <div className="mt-2 text-[10px] text-muted font-mono">正在估算预算…</div>}

    <button
      className="primary-button wide mt-3"
      onClick={onStart}
      disabled={running || estimate?.allowed === false || (config.mode === 'joint' && !config.enabledResearchAxes.length) || !config.enabledTradeAxes.length}
    >
      <Play size={14} /> {running
        ? (stage === 'preparing_data' ? '准备数据中…' : `运行中 ${Math.round(progress * 100)}%`)
        : '启动联合优化'}
    </button>
    {running && <button className="subtle-button wide mt-2 justify-center" onClick={onCancel}><X size={13} /> 取消任务</button>}
    {running && <div className="mt-2 text-center text-[10px] font-mono text-muted">
      {STAGE_LABELS[stage ?? ''] ?? stage ?? 'working'}
      {elapsedSec !== null ? ` · ${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, '0')}` : ''}
    </div>}
  </section>;
}
