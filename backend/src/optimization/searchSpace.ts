/**
 * 寻优搜索空间：只搜索交易参数（§10 / §18 第 6 条），不搜索 FDR 与 Lead-Lag
 * 结构参数。搜索轴定义留在这里，避免阈值/范围散落在业务代码中。
 */
import type { OptimizationAxis, PortfolioBacktestConfig } from '../../../shared/types.js';
import { BARS_PER_HOUR } from '../../../shared/constants.js';
import { DEFAULT_PORTFOLIO_CONFIG } from '../backtest/portfolioEngine.js';

/** 固定（不搜索）的进口参数 */
export const FIXED_PARAM_KEYS = [
  'initialCapital', 'feeRate', 'maxSymbolExposurePct', 'grossNotionalPct',
  'minLagEdge', 'trendFilter', 'slippageBps', 'seed',
] as const;

export const DEFAULT_SEARCH_AXES: OptimizationAxis[] = [
  { key: 'positionPct', min: 0.05, max: 0.5, step: 0.05 },
  { key: 'maxPositions', min: 1, max: 10, step: 1, integer: true },
  { key: 'signalZ', min: 1.5, max: 3.5, step: 0.5 },
  { key: 'takeProfitSigmaMult', min: 1.0, max: 4.0, step: 0.5 },
  { key: 'stopLossSigmaMult', min: 1.5, max: 5.0, step: 0.5 },
  { key: 'maxHoldBars', min: 4 * BARS_PER_HOUR, max: 24 * BARS_PER_HOUR, step: 2 * BARS_PER_HOUR, integer: true },
  { key: 'costFloorMultiple', min: 1, max: 6, step: 1, integer: true },
  { key: 'leverage', min: 1, max: 3, step: 1, integer: true },
];

export function axisDefaults(axes: OptimizationAxis[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const axis of axes) out[axis.key] = clampValue(axis, (axis.min + axis.max) / 2);
  return out;
}

export function clampValue(axis: OptimizationAxis, value: number): number {
  const v = Math.min(axis.max, Math.max(axis.min, value));
  if (axis.integer) return Math.round(v);
  return Math.round(v / axis.step) * axis.step;
}

export function axisIndex(axis: OptimizationAxis, value: number): number {
  return Math.round((clampValue(axis, value) - axis.min) / Math.max(1e-9, axis.step));
}

/** 将参数映射套到固定配置上，得到完整回测配置。 */
export function applyParams(base: PortfolioBacktestConfig, params: Record<string, number>, axes: OptimizationAxis[]): PortfolioBacktestConfig {
  const next: PortfolioBacktestConfig = { ...base };
  for (const axis of axes) {
    const value = params[axis.key];
    if (value === undefined) continue;
    (next as unknown as Record<string, unknown>)[axis.key] = clampValue(axis, value);
  }
  return next;
}

/** 参数签名缓存键：保证同参数组合命中同一次回测结果。 */
export function signature(base: PortfolioBacktestConfig, params: Record<string, number>, axes: OptimizationAxis[]): string {
  const applied = applyParams(base, params, axes) as unknown as Record<string, unknown>;
  return axes.map((a) => `${a.key}=${applied[a.key]}`).join('|');
}

export { DEFAULT_PORTFOLIO_CONFIG };

// ---------------------------------------------------------------------------
// 研究参数搜索空间（§5.1 / §10.2）
// ---------------------------------------------------------------------------

import { BARS_PER_HOUR as _BARS_PER_HOUR, BARS_PER_DAY as _BARS_PER_DAY, MAX_RESEARCH_CANDIDATES, SCREENING_PERMUTATIONS } from '../../../shared/constants.js';
import type { ResearchConfig, ResearchOptimizationAxis } from '../../../shared/types.js';
import { createRng } from '../util/rng.js';

export const RESEARCH_AXIS_KEYS = [
  'lookbackBars', 'maxLagBars', 'minOverlapBars', 'fdrQ', 'permutations', 'maxPairs', 'minLagEdge',
] as const;
export type ResearchAxisKey = (typeof RESEARCH_AXIS_KEYS)[number];

export const DEFAULT_RESEARCH_AXES: ResearchOptimizationAxis[] = [
  // Hyperliquid 5m 官方窗口约 17 天；嵌套折 + 20% 测试后第 0 折约只能容纳 ~3 天 lookback。
  { key: 'lookbackBars', min: 2 * _BARS_PER_DAY, max: 3 * _BARS_PER_DAY, step: _BARS_PER_DAY, integer: true },
  { key: 'maxLagBars', min: 2 * _BARS_PER_HOUR, max: 12 * _BARS_PER_HOUR, step: 2 * _BARS_PER_HOUR, integer: true },
  { key: 'minOverlapBars', min: 1 * _BARS_PER_DAY, max: 2 * _BARS_PER_DAY, step: _BARS_PER_DAY, integer: true },
  { key: 'fdrQ', min: 0.05, max: 0.2, step: 0.05 },
  { key: 'permutations', min: 100, max: 500, step: 50, integer: true },
  { key: 'maxPairs', min: 5, max: 30, step: 5, integer: true },
  { key: 'minLagEdge', min: 0, max: 0.01, step: 0.0025 },
];

function clampNumeric(min: number, max: number, step: number, integer: boolean | undefined, value: number): number {
  const bounded = Math.min(max, Math.max(min, value));
  const stepped = integer ? Math.round(bounded) : Math.round(bounded / step) * step;
  return integer ? stepped : Math.round(stepped * 1e9) / 1e9;
}

/** 研究轴允许的离散值（优先 candidates，否则 min..max 步进）。 */
export function researchAxisValues(axis: ResearchOptimizationAxis): number[] {
  if (axis.candidates && axis.candidates.length) return [...axis.candidates].sort((a, b) => a - b);
  const values: number[] = [];
  const step = Math.max(1e-9, axis.step);
  for (let v = axis.min; v <= axis.max + 1e-9; v += step) {
    const clamped = clampNumeric(axis.min, axis.max, step, axis.integer, v);
    if (!values.includes(clamped)) values.push(clamped);
  }
  return values;
}

export function clampResearchValue(axis: ResearchOptimizationAxis, value: number): number {
  const values = researchAxisValues(axis);
  return values.reduce((best, v) => (Math.abs(v - value) < Math.abs(best - value) ? v : best), values[0] ?? axis.min);
}

/** 将研究参数映射套到固定配置上，得到完整研究配置。 */
export function applyResearchParams(base: ResearchConfig, params: Record<string, number>, axes: ResearchOptimizationAxis[]): ResearchConfig {
  const next: ResearchConfig = { ...base };
  for (const axis of axes) {
    const value = params[axis.key];
    if (value === undefined) continue;
    (next as unknown as Record<string, number>)[axis.key] = clampResearchValue(axis, value);
  }
  return next;
}

/** 研究配置签名缓存键。 */
export function researchSignature(config: ResearchConfig): string {
  return RESEARCH_AXIS_KEYS.map((key) => `${key}=${config[key]}`).join('|');
}

/**
 * 依赖约束校验（§5.3）。返回错误列表；空数组表示通过。
 * 首版固定 trainRatio，不开放为搜索轴。
 */
export function validateResearchAxes(axes: ResearchOptimizationAxis[], base: ResearchConfig): string[] {
  const errors: string[] = [];
  const config = applyResearchParams(base, Object.fromEntries(axes.map((a) => [a.key, a.min])), axes);
  if (config.fdrQ <= 0 || config.fdrQ > 1) errors.push('fdrQ 必须在 (0, 1] 区间');
  for (const key of ['lookbackBars', 'maxLagBars', 'minOverlapBars', 'permutations', 'maxPairs'] as const) {
    if (!Number.isInteger(config[key]) || config[key] <= 0) errors.push(`${key} 必须为正整数`);
  }
  if (config.minOverlapBars + config.maxLagBars + MIN_JOINT_FOLD_BUFFER > config.lookbackBars) {
    errors.push('minOverlapBars + maxLagBars + 缓冲必须 <= lookbackBars');
  }
  for (const axis of axes) {
    if (!RESEARCH_AXIS_KEYS.includes(axis.key as ResearchAxisKey)) errors.push(`非法研究轴：${axis.key}`);
    if (axis.min > axis.max) errors.push(`研究轴 ${axis.key} 范围倒置`);
  }
  return errors;
}

/** 依赖约束中的验证缓冲（bar），防止研究窗口恰好贴着 cutoff。 */
const MIN_JOINT_FOLD_BUFFER = 2;

/**
 * 固定 seed 的分层候选生成（§6.2 阶段 A）：强制包含当前配置、各轴中点与边界锚点，
 * 其余用拉丁超立方式分层随机采样补齐预算。
 */
export function generateResearchCandidates(
  base: ResearchConfig,
  axes: ResearchOptimizationAxis[],
  count: number,
  seed: number,
): ResearchConfig[] {
  const rng = createRng(seed);
  const budget = Math.max(1, Math.min(MAX_RESEARCH_CANDIDATES, Math.trunc(count)));
  const candidates: ResearchConfig[] = [];
  const seen = new Set<string>();
  const push = (params: Record<string, number>): void => {
    const config = applyResearchParams(base, params, axes);
    const key = researchSignature(config);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(config);
  };

  push(Object.fromEntries(axes.map((a) => [a.key, base[a.key]]))); // 当前配置
  for (const axis of axes) {
    const values = researchAxisValues(axis);
    push({ [axis.key]: values[0] ?? axis.min }); // 边界锚点
    push({ [axis.key]: values.at(-1) ?? axis.max });
    push({ [axis.key]: (axis.min + axis.max) / 2 }); // 中点
  }
  // 分层采样补齐预算；axis 组合空间小于预算时及时终止，避免死循环。
  let guard = 0;
  while (candidates.length < budget && guard < budget * 40) {
    guard += 1;
    const params: Record<string, number> = {};
    for (const axis of axes) {
      const values = researchAxisValues(axis);
      const strata = Math.max(1, Math.min(values.length, Math.ceil(values.length / 2)));
      const stratum = Math.floor(rng.int(0, strata));
      const lo = Math.floor((stratum * values.length) / strata);
      const hi = Math.min(values.length, Math.floor(((stratum + 1) * values.length) / strata));
      params[axis.key] = values[Math.floor(rng.int(lo, hi))] ?? axis.min;
    }
    push(params);
  }
  return candidates.slice(0, budget);
}

/** 单个研究候选的"廉价筛选"评分（阶段 B）：覆盖率、方向一致性与 lag 稳定性。 */
export function cheapResearchScore(pairs: readonly { pairId: string; selectionRate?: number; lagStability?: number; signConsistency?: number }[]): number {
  if (!pairs.length) return 0;
  const selectionRate = pairs.reduce((sum, p) => sum + (p.selectionRate ?? 0), 0) / pairs.length;
  const lagStability = pairs.reduce((sum, p) => sum + (p.lagStability ?? 0), 0) / pairs.length;
  const signConsistency = pairs.reduce((sum, p) => sum + (p.signConsistency ?? 0), 0) / pairs.length;
  return 0.5 * selectionRate + 0.3 * lagStability + 0.2 * signConsistency;
}

export { SCREENING_PERMUTATIONS };
