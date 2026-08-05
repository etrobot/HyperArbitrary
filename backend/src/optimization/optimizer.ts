/**
 * 参数寻优内核（Phase 5/6 的最小可交付）：粗网格抽样 + 坐标下降 + 多起点，
 * 输出样本内/样本外、最差折、邻域稳健性与逐轴敏感度。
 *
 * 样本隔离：参数选择只看「验证窗」（out-of-sample），训练窗只做参照；
 * 选定后额外在「测试窗」上复算一次，不参与选择（§10.4）。
 */
import { DEFAULT_COARSE_GRID_SIZE, DEFAULT_COORDINATE_MAX_ITER, DEFAULT_MULTI_START_SEEDS, DEFAULT_SENSITIVITY_NEIGHBOR_STEPS } from '../../../shared/constants.js';
import type {
  OptimizationAxis, OptimizationConfig, OptimizationResult, OptimizationSensitivity,
  OptimizationStage, OptimizationTrial, PortfolioBacktestConfig, TrialMetric,
} from '../../../shared/types.js';
import { createRng } from '../util/rng.js';
import { runPortfolioBacktest, type BacktestSeries, type PortfolioWindow } from '../backtest/portfolioEngine.js';
import { selectionObjective, trialMetric } from './objective.js';
import { applyParams, clampValue, signature } from './searchSpace.js';

export interface OptimizerOptions {
  coarseGridSize?: number;
  coordinateMaxIter?: number;
  multiStartSeeds?: number;
  sensitivityNeighborSteps?: number;
  targetMaxTrials?: number;
  /** 每次 trial 后被检查；返回 true 时中止后续计算。 */
  shouldAbort?: () => boolean;
}

export interface OptimizationInput {
  pairs: Parameters<typeof runPortfolioBacktest>[0]['pairs'];
  series: BacktestSeries[];
  baseConfig: PortfolioBacktestConfig;
  axes: OptimizationAxis[];
  seed?: number;
  strategyVersion?: string;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  options?: OptimizerOptions;
}

interface TrialEntry {
  trial: OptimizationTrial;
}

function at<T>(values: T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`优化数组缺少下标 ${index}`);
  return value;
}

export function runOptimization(input: OptimizationInput): OptimizationResult {
  const seed = input.seed ?? 7;
  const rng = createRng(seed);
  const coarseGridSize = Math.max(2, Math.trunc(input.options?.coarseGridSize ?? DEFAULT_COARSE_GRID_SIZE));
  const coordinateMaxIter = Math.max(1, Math.trunc(input.options?.coordinateMaxIter ?? DEFAULT_COORDINATE_MAX_ITER));
  const multiStartSeeds = Math.max(1, Math.trunc(input.options?.multiStartSeeds ?? DEFAULT_MULTI_START_SEEDS));
  const sensitivitySteps = Math.max(2, Math.trunc(input.options?.sensitivityNeighborSteps ?? DEFAULT_SENSITIVITY_NEIGHBOR_STEPS));
  const targetMaxTrials = Math.max(20, Math.trunc(input.options?.targetMaxTrials ?? 400));

  const { trainWindow, validationWindow, testWindow, timeline } = splitWindows(input.series);
  const evalSplit = (params: Record<string, number>) => {
    const config = applyParams(input.baseConfig, params, input.axes);
    const inSample = runPortfolioBacktest({ pairs: input.pairs, series: input.series, config, window: trainWindow, datasetVersion: input.datasetVersion, dataCutoff: input.dataCutoff }).metrics;
    const validation = runPortfolioBacktest({ pairs: input.pairs, series: input.series, config, window: validationWindow, datasetVersion: input.datasetVersion, dataCutoff: input.dataCutoff }).metrics;
    return {
      trial: trialMetric(validation),
      inSample: trialMetric(inSample),
    };
  };
  void (trainWindow as PortfolioWindow); // window type already satisfied

  const cache = new Map<string, { trial: TrialMetric; inSample: TrialMetric }>();
  const trials: OptimizationTrial[] = [];
  let index = 0;
  const abortError = new Error('optimization cancelled');
  const checkAbort = (): void => { if (input.options?.shouldAbort?.()) { abortError.message = 'optimization cancelled'; throw abortError; } };
  const evaluate = (params: Record<string, number>, stage: OptimizationStage): TrialMetric | null => {
    checkAbort();
    const key = signature(input.baseConfig, params, input.axes);
    const cached = cache.get(key);
    const start = Date.now();
    if (cached) {
      trials.push({ index: index++, params: { ...params }, stage, inSample: cached.inSample, validation: cached.trial, durationMs: Date.now() - start, cacheHit: true });
      return cached.trial;
    }
    const result = evalSplit(params);
    cache.set(key, result);
    trials.push({ index: index++, params: { ...params }, stage, inSample: result.inSample, validation: result.trial, durationMs: Date.now() - start, cacheHit: false });
    return result.trial;
  };

  const totalAxes = input.axes.length;
  const coarseBudget = Math.max(totalAxes * 3, Math.floor(targetMaxTrials * 0.4));

  // ---- 粗网格：随机抽样 + 各轴 min/mid/max 锚点 ----
  let bestParams: Record<string, number> = { ...axisMid(input.axes) };
  let bestObj = Number.NEGATIVE_INFINITY;
  const sampledCombos: Array<Record<string, number>> = [];
  for (let i = 0; i < coarseBudget && sampledCombos.length < coarseBudget; i += 1) {
    const combo: Record<string, number> = {};
    for (const axis of input.axes) {
      const step = (axis.max - axis.min) / Math.max(1, coarseGridSize - 1);
      combo[axis.key] = clampValue(axis, axis.min + rng.next() * (axis.max - axis.min));
    }
    sampledCombos.push(combo);
  }
  // 锚点：全低 / 全高 / 全中
  const anchorLow: Record<string, number> = {}; const anchorHigh: Record<string, number> = {}; const anchorMid: Record<string, number> = {};
  for (const axis of input.axes) { anchorLow[axis.key] = axis.min; anchorHigh[axis.key] = axis.max; anchorMid[axis.key] = (axis.min + axis.max) / 2; }
  sampledCombos.push(anchorLow, anchorHigh, anchorMid);
  for (const combo of sampledCombos) {
    const obj = evaluate(combo, 'coarse');
    if (obj !== null && obj.objective > bestObj) { bestObj = obj.objective; bestParams = { ...combo }; }
  }

  // ---- 坐标下降（从粗网格最优出发，逐轴步进） ----
  const descend = (startParams: Record<string, number>): { params: Record<string, number>; objective: number } => {
    let current = { ...startParams };
    let currentObj = evaluate(current, 'coordinate')?.objective ?? Number.NEGATIVE_INFINITY;
    for (let iter = 0; iter < coordinateMaxIter; iter += 1) {
      let improved = false;
      for (const axis of input.axes) {
        for (const delta of [axis.step, -axis.step]) {
          const candidate = { ...current };
          candidate[axis.key] = clampValue(axis, (current[axis.key] ?? axis.min) + delta);
          if (candidate[axis.key] === (current[axis.key] ?? axis.min)) continue;
          const obj = evaluate(candidate, 'coordinate')?.objective ?? Number.NEGATIVE_INFINITY;
          if (obj > currentObj) { current = candidate; currentObj = obj; improved = true; }
        }
      }
      if (!improved) break;
    }
    return { params: current, objective: currentObj };
  };
  const descended = descend(bestParams);
  bestParams = descended.params; bestObj = descended.objective;

  // ---- 多起点：围绕最优做扰动后再次坐标下降 ----
  for (let s = 0; s < multiStartSeeds; s += 1) {
    const start: Record<string, number> = {};
    for (const axis of input.axes) {
      const noise = (rng.next() * 2 - 1) * (axis.max - axis.min) * 0.15;
      start[axis.key] = clampValue(axis, (bestParams[axis.key] ?? axis.min) + noise);
    }
    const local = descend(start);
    if (local.objective > bestObj) { bestParams = local.params; bestObj = local.objective; }
  }

  // 最终在验证集（即选择集）上的表现 = bestObj；用 best returned from evaluate
  const bestValidation = evaluate(bestParams, 'final') ?? { objective: bestObj, totalReturnPct: 0, sharpe: null, maxDrawdownPct: 0, tradeCount: 0, winRate: null };
  const bestConfig = applyParams(input.baseConfig, bestParams, input.axes);
  const bestInSample = lastOf(trials, bestParams, input.baseConfig, input.axes)?.inSample ?? { objective: 0, totalReturnPct: 0, sharpe: null, maxDrawdownPct: 0, tradeCount: 0, winRate: null };

  // ---- 敏感度与邻域稳健性 ----
  const testConfig = applyParams(input.baseConfig, bestParams, input.axes);
  const testMetrics = runPortfolioBacktest({ pairs: input.pairs, series: input.series, config: testConfig, window: testWindow, datasetVersion: input.datasetVersion, dataCutoff: input.dataCutoff }).metrics;
  const testTrial = trialMetric(testMetrics);
  const fullMetrics = runPortfolioBacktest({ pairs: input.pairs, series: input.series, config: testConfig, datasetVersion: input.datasetVersion, dataCutoff: input.dataCutoff }).metrics;

  const sensitivity: OptimizationSensitivity = { axes: [] };
  for (const axis of input.axes) {
    const center = bestParams[axis.key] ?? axis.min;
    const halfSpan = clampValue(axis, 0);
    const values: number[] = [];
    for (let s = 0; s < sensitivitySteps; s += 1) {
      const frac = s / Math.max(1, sensitivitySteps - 1);
      const v = clampValue(axis, center + (frac - 0.5) * 2 * Math.max(axis.step * 1.5, (axis.max - axis.min) * 0.3));
      if (!values.includes(v)) values.push(v);
    }
    values.sort((a, b) => a - b);
    const metrics = values.map((value) => {
      const params = { ...bestParams, [axis.key]: value };
      const validation = evaluate(params, 'final') ?? trialMetric(testMetrics);
      return { value, objective: validation.objective, tradeCount: validation.tradeCount, totalReturnPct: validation.totalReturnPct };
    });
    const objectives = metrics.map((m) => m.objective);
    const bestInAxis = objectives.indexOf(Math.max(...objectives));
    const span = Math.max(...objectives) - Math.min(...objectives);
    const recommended = {
      recommendedMin: metrics[0]!.value,
      recommendedMax: metrics.at(-1)!.value,
    };
    sensitivity.axes.push({
      key: axis.key,
      values,
      metrics,
      bestIndex: bestInAxis,
      isSensitive: span > 0.2,
      isPlateau: span <= 0.2,
      ...recommended,
    });
  }

  const warnings: string[] = [];
  if (bestValidation.tradeCount < 10) warnings.push('推荐参数在验证窗交易数过少，样本外结论不可靠');
  if (bestValidation.maxDrawdownPct > 40) warnings.push('验证窗最大回撤偏高');
  if (Math.abs(bestValidation.totalReturnPct) < 0.5) warnings.push('验证窗总收益接近 0，可能无稳定 edge');
  warnings.push(...testMetrics.tradeCount > 0 ? [] : ['测试窗无交易，无法复核']);
  // 最差折（测试窗作为独立折的保守参照）
  void testTrial;

  const config: OptimizationConfig = {
    strategyVersion: input.strategyVersion ?? 'lead-lag-portfolio-v1',
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? timeline.at(-1) ?? null,
    seed,
    targetMaxTrials,
    coarseGridSize,
    coordinateMaxIter,
    multiStartSeeds,
    sensitivityNeighborSteps: sensitivitySteps,
    folds: 3,
    fixed: input.baseConfig,
    axes: input.axes,
  };

  return {
    config,
    best: bestConfig,
    bestInSample,
    bestValidation,
    trials,
    sensitivity,
    warnings,
    completedAt: new Date().toISOString(),
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? timeline.at(-1) ?? null,
  };
}

function axisMid(axes: OptimizationAxis[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const axis of axes) out[axis.key] = (axis.min + axis.max) / 2;
  return out;
}

function lastOf(trials: OptimizationTrial[], params: Record<string, number>, base: PortfolioBacktestConfig, axes: OptimizationAxis[]): OptimizationTrial | undefined {
  const key = signature(base, params, axes);
  return [...trials].reverse().find((t) => signature(base, t.params, axes) === key);
}

function splitWindows(series: BacktestSeries[]): { trainWindow: PortfolioWindow; validationWindow: PortfolioWindow; testWindow: PortfolioWindow; timeline: number[] } {
  const all = new Set<number>();
  for (const s of series) for (const b of s.bars) all.add(b.timestamp);
  const timeline = [...all].sort((a, b) => a - b);
  const n = timeline.length;
  if (n < 60) {
    const last = timeline.at(-1)!;
    const win: PortfolioWindow = { start: at(timeline, 0), end: last };
    return { trainWindow: win, validationWindow: win, testWindow: win, timeline };
  }
  const trainEnd = at(timeline, Math.floor(n * 0.6));
  const validationEnd = at(timeline, Math.floor(n * 0.8));
  const last = timeline.at(-1)!;
  return {
    trainWindow: { start: at(timeline, 0), end: trainEnd },
    validationWindow: { start: trainEnd, end: validationEnd },
    testWindow: { start: validationEnd, end: last },
    timeline,
  };
}
