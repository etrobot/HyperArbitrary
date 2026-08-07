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
