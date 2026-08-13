/**
 * 休市偏离参数优化。
 *
 * 休市策略没有需要重新拟合的模型参数，因此这里采用严格按时间切分的
 * 时间切分验证：每个候选配置只在历史验证折上评分，最后一段作为独立测试窗，
 * 只在选择完成后评估。所有候选都复用同一份已准备好的 5m / 正股日 K 数据。
 */
import { createRng } from '../util/rng.js';
import { runOffHoursAnalysis, type OffHoursSymbolInput } from './engine.js';
import {
  OFFHOURS_OPTIMIZATION_VERSION,
  OFFHOURS_MIN_SESSION_COVERAGE,
  OFFHOURS_REFERENCE_MISMATCH_LIMIT,
} from '../../../shared/constants.js';
import type {
  OffHoursConfig,
  OffHoursOptimizationAxis,
  OffHoursOptimizationFoldMetric,
  OffHoursOptimizationResult,
  OffHoursOptimizationSensitivity,
  OffHoursOptimizationTrial,
} from '../../../shared/types.js';
import type { OffHoursWindow } from './calendar.js';

export const DEFAULT_OFFHOURS_OPTIMIZATION_AXES: OffHoursOptimizationAxis[] = [
  { key: 'entryDeviation', label: '开仓偏离', min: 0.02, max: 0.12, step: 0.01 },
  { key: 'exitDeviation', label: '平仓偏离', min: 0.0025, max: 0.04, step: 0.0025 },
  { key: 'maxPositions', label: '最大持仓', min: 1, max: 10, step: 1, integer: true },
  { key: 'grossNotionalPct', label: '组合毛敞口', min: 0.25, max: 2, step: 0.25 },
  { key: 'takeProfit', label: '止盈', min: 0.005, max: 0.08, step: 0.005 },
  { key: 'stopLoss', label: '止损', min: 0.005, max: 0.08, step: 0.005 },
  { key: 'maxHoldBars', label: '最长持有', min: 12, max: 144, step: 12, integer: true },
  { key: 'hedgeStep', label: '对冲步长', min: 0.01, max: 0.05, step: 0.005 },
  { key: 'hedgeFraction', label: '单次对冲', min: 0.05, max: 0.5, step: 0.05 },
  { key: 'maxHedgeRatio', label: '对冲上限', min: 0.2, max: 1, step: 0.1 },
];

export interface OffHoursOptimizationInput {
  symbols: OffHoursSymbolInput[];
  windows: OffHoursWindow[];
  tradingDates: string[];
  baseConfig: OffHoursConfig;
  axes: OffHoursOptimizationAxis[];
  folds: number;
  trials: number;
  costScenariosBps: number[];
  seed?: number;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  shouldAbort?: () => boolean;
  progress?: (progress: number, stage?: 'optimizing' | 'stress_testing') => void;
}

interface AggregateMetric {
  objective: number;
  totalReturnPct: number;
  sharpe: number | null;
  maxDrawdownPct: number;
  tradeCount: number;
  winRate: number | null;
}

function clamp(axis: OffHoursOptimizationAxis, value: number): number {
  const bounded = Math.min(axis.max, Math.max(axis.min, value));
  if (axis.integer) return Math.round(bounded);
  const stepped = Math.round(bounded / axis.step) * axis.step;
  return Math.round(stepped * 1e9) / 1e9;
}

function axisMid(axis: OffHoursOptimizationAxis): number {
  return clamp(axis, (axis.min + axis.max) / 2);
}

function applyParams(base: OffHoursConfig, params: Record<string, number>, axes: OffHoursOptimizationAxis[]): OffHoursConfig {
  const patch: Partial<OffHoursConfig> = {};
  for (const axis of axes) {
    const value = params[axis.key];
    if (value !== undefined) (patch as Record<string, number>)[axis.key] = clamp(axis, value);
  }
  const config = { ...base, ...patch } as OffHoursConfig;
  if (config.exitDeviation >= config.entryDeviation) config.exitDeviation = Math.max(0.0001, config.entryDeviation / 2);
  config.maxPositions = Math.max(1, Math.min(31, Math.trunc(config.maxPositions)));
  config.grossNotionalPct = Math.max(0.01, Math.min(5, config.grossNotionalPct));
  config.maxHoldBars = Math.max(1, Math.min(7 * 24 * 12, Math.trunc(config.maxHoldBars)));
  config.maxNotional = Math.max(config.maxNotional, config.maxCoreNotional);
  return config;
}

function datesForWindows(windows: OffHoursWindow[]): string[] {
  return [...new Set(windows.flatMap((window) => [window.sessionDate, window.nextTradeDate]))].sort();
}

function evaluateConfig(
  input: OffHoursOptimizationInput,
  config: OffHoursConfig,
  windows: OffHoursWindow[],
): AggregateMetric {
  if (!windows.length) return { objective: -100, totalReturnPct: 0, sharpe: null, maxDrawdownPct: 0, tradeCount: 0, winRate: null };
  const result = runOffHoursAnalysis({
    symbols: input.symbols,
    windows,
    tradingDates: datesForWindows(windows),
    config,
    windowStart: windows[0]!.windowStart,
    windowEnd: windows.at(-1)!.windowEnd,
    minCoverage: OFFHOURS_MIN_SESSION_COVERAGE,
    mismatchLimit: OFFHOURS_REFERENCE_MISMATCH_LIMIT,
  });
  const metrics = result.portfolio;
  // Keep a non-finite metric from poisoning the ranking when a malformed or
  // numerically degenerate input reaches the optimizer.
  const totalReturnPct = Number.isFinite(metrics.totalReturnPct) ? metrics.totalReturnPct : -100;
  const maxDrawdownPct = Number.isFinite(metrics.maxDrawdownPct) ? metrics.maxDrawdownPct : 100;
  const sharpe = metrics.sharpe !== null && Number.isFinite(metrics.sharpe) ? metrics.sharpe : null;
  const tradePenalty = metrics.tradeCount < 2 ? (2 - metrics.tradeCount) * 1.5 : 0;
  const objective = totalReturnPct - maxDrawdownPct * 0.45 + (sharpe ?? 0) * 0.35 - tradePenalty;
  return {
    objective,
    totalReturnPct,
    sharpe,
    maxDrawdownPct,
    tradeCount: metrics.tradeCount,
    winRate: metrics.winRate,
  };
}

function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function aggregate(folds: AggregateMetric[]): AggregateMetric {
  if (!folds.length) return { objective: -100, totalReturnPct: 0, sharpe: null, maxDrawdownPct: 0, tradeCount: 0, winRate: null };
  const objectives = folds.map((fold) => fold.objective);
  const average = mean(objectives);
  const dispersion = Math.sqrt(mean(objectives.map((value) => (value - average) ** 2)));
  const sharpes = folds.map((fold) => fold.sharpe).filter((value): value is number => value !== null);
  const totalTrades = folds.reduce((sum, fold) => sum + fold.tradeCount, 0);
  const weightedWins = folds.reduce((sum, fold) => sum + (fold.winRate ?? 0) * fold.tradeCount, 0);
  return {
    objective: average - dispersion * 0.35,
    totalReturnPct: mean(folds.map((fold) => fold.totalReturnPct)),
    sharpe: sharpes.length ? median(sharpes) : null,
    maxDrawdownPct: Math.max(...folds.map((fold) => fold.maxDrawdownPct), 0),
    tradeCount: totalTrades,
    winRate: totalTrades ? weightedWins / totalTrades : null,
  };
}

function splitWindows(windows: OffHoursWindow[], foldCount: number): { validation: OffHoursWindow[][]; test: OffHoursWindow[] } {
  if (windows.length < 3) return { validation: [], test: windows.slice(-1) };
  const testCount = Math.max(1, Math.floor(windows.length * 0.2));
  const development = windows.slice(0, Math.max(1, windows.length - testCount));
  const count = Math.max(1, Math.min(foldCount, development.length));
  const chunks: OffHoursWindow[][] = [];
  for (let index = 0; index < count; index += 1) {
    const start = Math.floor(index * development.length / count);
    const end = Math.max(start + 1, Math.floor((index + 1) * development.length / count));
    chunks.push(development.slice(start, end));
  }
  return { validation: chunks.filter((chunk) => chunk.length), test: windows.slice(development.length) };
}

function trialParams(input: OffHoursOptimizationInput, rng: ReturnType<typeof createRng>, index: number): Record<string, number> {
  const params: Record<string, number> = {};
  for (const axis of input.axes) {
    if (index === 0) params[axis.key] = axisMid(axis);
    else params[axis.key] = clamp(axis, axis.min + rng.next() * (axis.max - axis.min));
  }
  return params;
}

function foldMetric(foldIndex: number, windows: OffHoursWindow[], metric: AggregateMetric): OffHoursOptimizationFoldMetric {
  return {
    foldIndex,
    windowStart: windows[0]?.windowStart ?? 0,
    windowEnd: windows.at(-1)?.windowEnd ?? 0,
    objective: metric.objective,
    totalReturnPct: metric.totalReturnPct,
    sharpe: metric.sharpe,
    maxDrawdownPct: metric.maxDrawdownPct,
    tradeCount: metric.tradeCount,
    winRate: metric.winRate,
  };
}

export function runOffHoursOptimization(input: OffHoursOptimizationInput): OffHoursOptimizationResult {
  const seed = input.seed ?? 7;
  const rng = createRng(seed);
  const { validation, test: testWindows } = splitWindows(input.windows, input.folds);
  const warnings: string[] = [];
  if (validation.length < 2 || testWindows.length < 1) warnings.push('可用休市段不足，滚动验证或独立测试窗样本偏小');
  if (!input.axes.length) warnings.push('没有启用任何优化参数轴，返回基准配置');

  const trials: OffHoursOptimizationTrial[] = [];
  let bestParams: Record<string, number> = Object.fromEntries(input.axes.map((axis) => [axis.key, axisMid(axis)]));
  let bestAggregate = -Infinity;
  const targetTrials = Math.max(1, Math.trunc(input.trials));
  for (let index = 0; index < targetTrials; index += 1) {
    if (input.shouldAbort?.()) throw new Error('off-hours optimization cancelled');
    const started = Date.now();
    const params = trialParams(input, rng, index);
    const config = applyParams(input.baseConfig, params, input.axes);
    const foldAggregates = validation.map((windows) => evaluateConfig(input, config, windows));
    const aggregateMetric = aggregate(foldAggregates);
    const foldMetrics = foldAggregates.map((metric, foldIndex) => foldMetric(foldIndex, validation[foldIndex]!, metric));
    if (aggregateMetric.objective > bestAggregate) {
      bestAggregate = aggregateMetric.objective;
      bestParams = params;
    }
    trials.push({
      index,
      params: params as Partial<Record<keyof OffHoursConfig, number>>,
      validation: foldMetrics,
      objective: aggregateMetric.objective,
      totalReturnPct: aggregateMetric.totalReturnPct,
      sharpe: aggregateMetric.sharpe,
      maxDrawdownPct: aggregateMetric.maxDrawdownPct,
      tradeCount: aggregateMetric.tradeCount,
      winRate: aggregateMetric.winRate,
      costStressReturnPct: null,
      durationMs: Date.now() - started,
    });
    input.progress?.(Math.min(0.8, ((index + 1) / targetTrials) * 0.8), 'optimizing');
  }

  const bestConfig = applyParams(input.baseConfig, bestParams, input.axes);
  const bestTrial = [...trials].sort((a, b) => b.objective - a.objective)[0] ?? null;
  const bestValidation = bestTrial ? {
    objective: bestTrial.objective,
    totalReturnPct: bestTrial.totalReturnPct,
    sharpe: bestTrial.sharpe,
    maxDrawdownPct: bestTrial.maxDrawdownPct,
    tradeCount: bestTrial.tradeCount,
    winRate: bestTrial.winRate,
  } : null;

  const testMetric = testWindows.length ? evaluateConfig(input, bestConfig, testWindows) : null;
  const costStress: OffHoursOptimizationResult['costStress'] = [];
  for (const slippageBps of [...new Set(input.costScenariosBps)].sort((a, b) => a - b)) {
    if (input.shouldAbort?.()) throw new Error('off-hours optimization cancelled');
    const stressed = evaluateConfig(input, { ...bestConfig, slippageBps }, testWindows.length ? testWindows : input.windows);
    costStress.push({ slippageBps, totalReturnPct: stressed.totalReturnPct, sharpe: stressed.sharpe, maxDrawdownPct: stressed.maxDrawdownPct, tradeCount: stressed.tradeCount });
  }
  input.progress?.(0.9, 'stress_testing');

  const sensitivity: OffHoursOptimizationSensitivity[] = [];
  for (const axis of input.axes) {
    const center = bestParams[axis.key] ?? axisMid(axis);
    const values = [...new Set([clamp(axis, center - axis.step), clamp(axis, center), clamp(axis, center + axis.step)])].sort((a, b) => a - b);
    const objectives = values.map((value) => {
      const params = { ...bestParams, [axis.key]: value };
      const config = applyParams(input.baseConfig, params, input.axes);
      return aggregate(validation.map((windows) => evaluateConfig(input, config, windows))).objective;
    });
    const bestIndex = objectives.indexOf(Math.max(...objectives));
    sensitivity.push({ key: axis.key, values, objectives, bestIndex, recommendedMin: values[0]!, recommendedMax: values.at(-1)! });
  }
  input.progress?.(1, 'stress_testing');

  if (bestValidation && bestValidation.tradeCount < 4) warnings.push('推荐参数验证窗交易数过少，样本外结论不可靠');
  if (bestValidation && bestValidation.maxDrawdownPct > 35) warnings.push('推荐参数验证窗最大回撤偏高');
  if (bestValidation && bestValidation.totalReturnPct <= 0) warnings.push('验证窗稳健收益非正，建议谨慎使用');
  const recommendationStatus = !bestValidation || validation.length < 2
    ? 'insufficient_data' as const
    : bestValidation.totalReturnPct > 0 && bestValidation.maxDrawdownPct < 35 && bestValidation.tradeCount >= 4
      ? 'recommended' as const
      : bestValidation.totalReturnPct > -1 ? 'watch' as const : 'not_recommended' as const;

  return {
    mode: 'offhours',
    bestConfig,
    bestValidation,
    test: testMetric ? { totalReturnPct: testMetric.totalReturnPct, sharpe: testMetric.sharpe, maxDrawdownPct: testMetric.maxDrawdownPct, tradeCount: testMetric.tradeCount, winRate: testMetric.winRate } : null,
    folds: bestTrial?.validation ?? [],
    trials: trials.sort((a, b) => b.objective - a.objective),
    sensitivity,
    costStress,
    warnings,
    recommendationStatus,
    strategyVersion: OFFHOURS_OPTIMIZATION_VERSION,
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? null,
    seed,
    completedAt: new Date().toISOString(),
  };
}
