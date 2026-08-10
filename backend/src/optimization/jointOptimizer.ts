/**
 * 联合优化编排（§6 / §10.4）：外层搜索研究参数，每折动态产生配对，内层搜索
 * 交易参数，使用嵌套时间序列验证、成本压力、稳健目标函数与最终测试窗。
 *
 * 样本隔离：
 *  - 最终测试窗只运行一次，不参与选择、敏感度或排名；
 *  - 每折研究只读取该折 researchEnd 之前的数据；
 *  - 配对最早从 selectionStart（researchEnd 的下一根 bar）生效。
 */
import {
  BARS_PER_DAY,
  DAY_MS,
  DEFAULT_JOINT_COST_SCENARIOS_BPS,
  JOINT_OBJECTIVE_VERSION,
  PORTFOLIO_STRATEGY_VERSION,
  RESEARCH_STRATEGY_VERSION,
  SCREENING_PERMUTATIONS,
  TREND_CONFIG_VERSION,
  TOTAL_HISTORY_DAYS,
} from '../../../shared/constants.js';
import type {
  JointFoldMetric,
  JointOptimizationResult,
  JointOptimizationStage,
  JointOptimizationTrial,
  OptimizationAxis,
  OptimizationSensitivity,
  PortfolioBacktestConfig,
  ResearchConfig,
  ResearchOptimizationAxis,
  TrialMetric,
} from '../../../shared/types.js';
import type { ResearchSeries } from '../research/engine.js';
import { runResearch } from '../research/engine.js';
import { buildBacktestContext } from '../backtest/context.js';
import { runPortfolioBacktest } from '../backtest/portfolioEngine.js';
import { recommendationStatus, selectionObjective, trialMetric as toTrialMetric } from './objective.js';
import { applyParams, clampValue, applyResearchParams, validateResearchAxes, generateResearchCandidates, researchSignature, cheapResearchScore } from './searchSpace.js';
import { buildSplitSchedule, maxFeasibleResearchBars, type SplitSchedule } from './timeSeriesSplitter.js';
import { createRng } from '../util/rng.js';
import { structuredLog } from '../util/structuredLog.js';

export interface JointBudget {
  maxResearchCandidates: number;
  shortlistedCandidates: number;
  tradeTrialsPerCandidate: number;
}

export interface JointOptimizationInput {
  series: ResearchSeries[];
  baseResearchConfig: ResearchConfig;
  baseBacktestConfig: PortfolioBacktestConfig;
  researchAxes: ResearchOptimizationAxis[];
  tradeAxes: OptimizationAxis[];
  validation: { innerFolds: number; finalTestRatio: number; minValidFolds: number; rollStepBars?: number };
  costScenariosBps?: number[];
  budget: JointBudget;
  seed?: number;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  researchStrategyVersion?: string;
  portfolioStrategyVersion?: string;
  shouldAbort?: () => boolean;
  progress?: (fraction: number, stage: JointOptimizationStage, detail?: Record<string, unknown>) => void;
}

interface CandPair {
  index: number;
  config: ResearchConfig;
  signature: string;
  status: 'screened_out' | 'optimized' | 'failed' | 'invalid';
  eliminationReason?: string;
  cheapScore: number | null;
  robustScore: number | null;
  pairStability: number | null;
  selectedPairCount: number;
  foldCount: number;
  durationMs: number;
}

interface FoldEval {
  foldIndex: number;
  researchCutoff: number;
  validationStart: number;
  validationEnd: number;
  objective: number;
  totalReturnPct: number;
  sharpe: number | null;
  maxDrawdownPct: number;
  tradeCount: number;
  winRate: number | null;
}

interface TradeEval {
  validation: TrialMetric;
  foldMetrics: FoldEval[];
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function runJointOptimization(input: JointOptimizationInput): JointOptimizationResult {
  const seed = input.seed ?? 7;
  const rng = createRng(seed);
  const costBps = input.costScenariosBps?.length ? [...input.costScenariosBps] : [...DEFAULT_JOINT_COST_SCENARIOS_BPS];
  const abortError = new Error('joint optimization cancelled');
  const checkAbort = (): void => { if (input.shouldAbort?.()) throw abortError; };

  const progress = (fraction: number, stage: JointOptimizationStage, detail?: Record<string, unknown>): void => {
    input.progress?.(Math.min(1, Math.max(0, fraction)), stage, detail);
  };

  // ---- 校验与切分 ----
  progress(0.01, 'validating');
  const fitWarnings: string[] = [];
  const timestamps = Array.from(new Set(input.series.flatMap((s) => s.bars.map((b) => b.timestamp)))).sort((a, b) => a - b);
  const splitOpts = {
    innerFolds: input.validation.innerFolds,
    finalTestRatio: input.validation.finalTestRatio,
  };
  const feasibleLookback = maxFeasibleResearchBars(timestamps.length, splitOpts);
  const { researchAxes, baseResearchConfig, requiredResearchBars } = fitResearchAxesToHistory({
    axes: input.researchAxes,
    base: input.baseResearchConfig,
    feasibleLookback,
    warnings: fitWarnings,
  });
  if (feasibleLookback < requiredResearchBars) {
    const haveDays = (timestamps.length / BARS_PER_DAY).toFixed(1);
    const needDays = (requiredResearchBars / BARS_PER_DAY).toFixed(1);
    const fitDays = (feasibleLookback / BARS_PER_DAY).toFixed(1);
    const suggestedStart = new Date((timestamps.at(-1) ?? Date.now()) - TOTAL_HISTORY_DAYS * DAY_MS)
      .toISOString()
      .slice(0, 10);
    return failedResult(
      input,
      seed,
      `数据不足：当前约 ${haveDays} 天（${timestamps.length} bars），嵌套验证后第 0 折最多容纳 lookback≈${fitDays} 天；` +
      `研究轴/配置要求至少 ${needDays} 天。请把开始日期调到 ${suggestedStart} 或更早，或缩小 lookbackBars / 减少 innerFolds。` +
      `当前下载归档为 1h 数据，不能替代本策略所需的 5m bars`,
      input.progress,
      'insufficient_data',
    );
  }
  const axisErrors = validateResearchAxes(researchAxes, baseResearchConfig);
  if (axisErrors.length) {
    return failedResult(input, seed, `研究参数校验失败：${axisErrors.join('；')}`, input.progress);
  }
  let schedule: SplitSchedule;
  try {
    schedule = buildSplitSchedule(timestamps, { ...splitOpts, requiredResearchBars });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failedResult(input, seed, message.startsWith('数据不足') ? message : `数据不足：${message}`, input.progress, 'insufficient_data');
  }

  // ---- 缓存 ----
  const researchCache = new Map<string, { pairs: Parameters<typeof runPortfolioBacktest>[0]['pairs']; selectedPairCount: number; pairStability: number }>();
  const researchFor = (config: ResearchConfig, fold: { researchEnd: number }): { pairs: Parameters<typeof runPortfolioBacktest>[0]['pairs']; selectedPairCount: number; pairStability: number } => {
    const key = `${researchSignature(config)}|${fold.researchEnd}`;
    const cached = researchCache.get(key);
    if (cached) return cached;
    checkAbort();
    const result = runResearch({ series: input.series, config, seed, dataCutoff: fold.researchEnd, datasetVersion: input.datasetVersion });
    const pairs = result.pairs;
    const stability = pairs.length ? cheapResearchScore(pairs) : 0;
    const entry = { pairs, selectedPairCount: pairs.length, pairStability: stability };
    researchCache.set(key, entry);
    return entry;
  };

  // ---- 阶段 A：研究候选生成 ----
  progress(0.05, 'sampling_research', { count: input.budget.maxResearchCandidates });
  const candidates = generateResearchCandidates(baseResearchConfig, researchAxes, input.budget.maxResearchCandidates, seed);
  const candidateResults: CandPair[] = candidates.map((config, index) => ({
    index, config, signature: researchSignature(config),
    status: 'screened_out', cheapScore: null, robustScore: null, pairStability: null,
    selectedPairCount: 0, foldCount: 0, durationMs: 0,
  }));

  // 开发区间：用于研究候选与交易参数选择（截止到 finalTest.start）。
  const devContext = buildBacktestContext({ series: input.series, datasetVersion: input.datasetVersion, dataCutoff: schedule.finalTest.start });

  // ---- 阶段 B：廉价研究筛选 ----
  progress(0.1, 'screening_research');
  for (let i = 0; i < candidates.length; i += 1) {
    checkAbort();
    const started = Date.now();
    const config = { ...candidates[i]!, permutations: Math.min(SCREENING_PERMUTATIONS, candidates[i]!.permutations) };
    try {
      const screen = runResearch({ series: input.series, config, seed, dataCutoff: schedule.finalTest.start, datasetVersion: input.datasetVersion });
      candidateResults[i]!.cheapScore = cheapResearchScore(screen.pairs);
      candidateResults[i]!.selectedPairCount = screen.pairs.length;
      candidateResults[i]!.durationMs = Date.now() - started;
    } catch (error) {
      candidateResults[i]!.status = 'invalid';
      candidateResults[i]!.eliminationReason = error instanceof Error ? error.message : String(error);
      candidateResults[i]!.durationMs = Date.now() - started;
    }
  }
  const shortlisted = [...candidateResults]
    .filter((c) => c.status !== 'invalid' && (c.cheapScore ?? 0) > 0)
    .sort((a, b) => (b.cheapScore ?? 0) - (a.cheapScore ?? 0))
    .slice(0, input.budget.shortlistedCandidates);
  for (const c of candidateResults) {
    if (!shortlisted.includes(c)) c.status = 'screened_out';
  }

  // ---- 阶段 C：交易内层优化（每候选独立预算） ----
  progress(0.25, 'optimizing_trades');
  const minTradesFn = () => Math.max(10, Math.ceil((schedule.finalTest.start - schedule.timeline[0]!) / (24 * 60 * 60 * 1000) * 2));
  const minTrades = minTradesFn();

  const candidateEvals = new Map<string, { bestParams: Record<string, number>; bestValidation: TrialMetric; bestFolds: FoldEval[]; robust: number; costScenarios: CostMetric[]; sensitivity: number; pairStability: number; eliminated: string | null; trials: JointOptimizationTrial[] }>();

  for (let ci = 0; ci < shortlisted.length; ci += 1) {
    const cand = shortlisted[ci]!;
    checkAbort();
    const started = Date.now();
    cand.status = 'optimized';
    const budget = input.budget.tradeTrialsPerCandidate;
    const evalFn = (params: Record<string, number>): TradeEval => {
      const config = applyParams(input.baseBacktestConfig, params, input.tradeAxes);
      const foldMetrics: FoldEval[] = [];
      for (const fold of schedule.folds) {
        const { pairs } = researchFor(cand.config, fold);
        const metrics = runPortfolioBacktest({ pairs, series: input.series, context: devContext, config, window: { start: fold.validationStart, end: fold.validationEnd }, datasetVersion: input.datasetVersion, dataCutoff: schedule.finalTest.start }).metrics;
        foldMetrics.push({
          foldIndex: fold.index,
          researchCutoff: fold.researchEnd,
          validationStart: fold.validationStart,
          validationEnd: fold.validationEnd,
          objective: selectionObjective(metrics),
          totalReturnPct: metrics.totalReturnPct,
          sharpe: metrics.sharpe,
          maxDrawdownPct: metrics.maxDrawdownPct,
          tradeCount: metrics.tradeCount,
          winRate: metrics.winRate,
        });
      }
      return { validation: aggregate(foldMetrics), foldMetrics };
    };

    const { bestParams, bestValidation, bestFolds, trials } = searchTradeParams(cand, evalFn, input.tradeAxes, budget, seed ^ ci, input.baseBacktestConfig, checkAbort);
    cand.durationMs += Date.now() - started;

    // ---- 阶段 D：成本压力 ----
    const costScenarios = costBps.map((bps) => runCostScenario(cand, bestParams, bps, schedule, devContext, input, researchFor));
    const base = costScenarios.find((c) => c.slippageBps === 0) ?? costScenarios[0]!;
    const extreme = costScenarios.find((c) => c.slippageBps === Math.max(...costBps)) ?? costScenarios.at(-1)!;

    // 稳健目标与硬约束
    const baseScores = bestFolds.map((f) => f.objective);
    const worstFoldDrawdown = Math.max(...bestFolds.map((f) => Math.abs(f.maxDrawdownPct)), 0);
    const disp = foldScoreDispersion(baseScores);
    const costFrag = costFragilityScore(base, extreme);
    const sens = computeSensitivity(cand, bestParams, evalFn, input.tradeAxes);
    const pairStab = bestFolds.length ? bestFolds.reduce((s, f, idx) => s + (researchFor(cand.config, schedule.folds[idx]!).pairStability ?? 0), 0) / bestFolds.length : 0;
    const robust = median(baseScores) - JOINT_OBJECTIVE_WEIGHTS_VALUES.foldDispersion * disp - JOINT_OBJECTIVE_WEIGHTS_VALUES.worstFoldDrawdown * worstFoldDrawdown - JOINT_OBJECTIVE_WEIGHTS_VALUES.costFragility * costFrag - JOINT_OBJECTIVE_WEIGHTS_VALUES.parameterSensitivity * sens + JOINT_OBJECTIVE_WEIGHTS_VALUES.pairStability * pairStab;

    const eliminated = failsHard({
      validFoldCount: bestFolds.length,
      minValidFolds: input.validation.minValidFolds,
      tradeCount: bestValidation.tradeCount,
      minTrades,
      maxDrawdownPct: bestValidation.maxDrawdownPct,
      maxDrawdownLimit: 40,
      extremeTradeCount: extreme.tradeCount,
      pairCount: bestFolds.length ? bestFolds.reduce((s, f, idx) => s + researchFor(cand.config, schedule.folds[idx]!).selectedPairCount, 0) / bestFolds.length : 0,
      minPairCount: 1,
    });

    cand.robustScore = robust;
    cand.pairStability = pairStab;
    cand.foldCount = bestFolds.length;
    if (eliminated) cand.eliminationReason = eliminated;
    candidateEvals.set(cand.signature, { bestParams, bestValidation, bestFolds, robust, costScenarios, sensitivity: sens, pairStability: pairStab, eliminated, trials });
    progress(0.25 + (ci + 1) / Math.max(1, shortlisted.length) * 0.6, 'optimizing_trades', { candidateIndex: cand.index, robustScore: robust });
  }

  // ---- 选择赢家 ----
  const eligible = [...candidateEvals.entries()].filter(([, e]) => e.eliminated === null);
  let winner: { cand: CandPair; eval: NonNullable<ReturnType<typeof candidateEvals.get>> } | null = null;
  for (const cand of shortlisted) {
    const ev = candidateEvals.get(cand.signature);
    if (!ev || ev.eliminated) continue;
    if (!winner || ev.robust > winner.eval.robust) winner = { cand, eval: ev };
  }

  // ---- 敏感度（只对赢家） ----
  progress(0.88, 'sensitivity');
  let sensitivity: OptimizationSensitivity = { axes: [] };
  if (winner) {
    sensitivity = buildSensitivity(winner.cand, winner.eval, schedule, devContext, input, researchFor);
  }

  // ---- 阶段 E：冻结与最终测试 ----
  progress(0.95, 'final_holdout');
  let test: TrialMetric | null = null;
  let testContext: ReturnType<typeof buildBacktestContext> | null = null;
  if (winner) {
    const freezeConfig = winner.cand.config;
    const freezeParams = winner.eval.bestParams;
    const finalPairs = (() => {
      const result = runResearch({ series: input.series, config: freezeConfig, seed, dataCutoff: schedule.finalTest.start, datasetVersion: input.datasetVersion });
      return result.pairs;
    })();
    testContext = buildBacktestContext({ series: input.series, datasetVersion: input.datasetVersion, dataCutoff: input.dataCutoff ?? schedule.timeline.at(-1) });
    const testConfig = applyParams(input.baseBacktestConfig, freezeParams, input.tradeAxes);
    const metrics = runPortfolioBacktest({ pairs: finalPairs, series: input.series, context: testContext, config: testConfig, window: { start: schedule.finalTest.start, end: schedule.finalTest.end }, datasetVersion: input.datasetVersion, dataCutoff: input.dataCutoff ?? schedule.timeline.at(-1) }).metrics;
    test = toTrialMetric(metrics);
  }
  progress(1, 'completed');

  // ---- 组装结果与推荐状态 ----
  const warnings: string[] = [...fitWarnings];
  const eliminatedReasons = candidateResults.filter((c) => c.eliminationReason).map((c) => `${c.signature}: ${c.eliminationReason}`);
  if (!winner) {
    warnings.push('没有候选通过全部硬约束，未输出推荐参数');
  } else if (winner.eval.bestValidation.tradeCount < 10) {
    warnings.push('推荐参数在验证窗交易数偏少，样本外结论需谨慎');
  }
  if (test && test.tradeCount < 1) warnings.push('最终测试窗无交易，无法独立复核');
  if (test && !winner) warnings.push('测试窗未运行或未参与选择');

  const status = recommendationStatus({
    // 运行到这里说明 schedule 已成功形成；无 winner 是候选不合格，不是数据折缺失。
    validFoldCount: winner ? winner.eval.bestFolds.length : schedule.folds.length,
    minValidFolds: input.validation.minValidFolds,
    test,
    eliminatedReason: winner ? winner.eval.eliminated : 'no eligible candidate',
    // 拟合提示不计入 watch；仅业务警告影响推荐状态
    warnings: warnings.filter((w) => !w.startsWith('已按可用历史')),
    computationalFailure: false,
  });

  const foldMetrics: JointFoldMetric[] = winner ? winner.eval.bestFolds.map((f) => ({ ...f })) : [];
  const trials: JointOptimizationTrial[] = winner ? winner.eval.trials : [];
  const costScenarios: CostMetric[] = winner ? winner.eval.costScenarios : costBps.map((bps) => ({ slippageBps: bps, totalReturnPct: 0, sharpe: null, maxDrawdownPct: 0, tradeCount: 0, costShareOfGrossPnl: null }));

  structuredLog({ level: 'info', module: 'jointOptimizer', stage: 'complete', operation: 'jointOptimization', seed, datasetVersion: input.datasetVersion, dataCutoff: input.dataCutoff, recommendationStatus: status, winner: winner?.cand.signature ?? null });

  return {
    mode: 'joint',
    bestResearchConfig: winner ? winner.cand.config : null,
    bestBacktestConfig: winner ? applyParams(input.baseBacktestConfig, winner.eval.bestParams, input.tradeAxes) : null,
    bestResearchCandidateIndex: winner ? winner.cand.index : null,
    bestValidation: winner ? winner.eval.bestValidation : null,
    test,
    folds: foldMetrics,
    costScenarios,
    researchCandidates: candidateResults.map((c) => ({
      index: c.index,
      researchConfig: c.config,
      status: c.status,
      eliminationReason: c.eliminationReason,
      cheapScore: c.cheapScore,
      robustScore: c.robustScore,
      selectedPairCount: c.selectedPairCount,
      pairStability: c.pairStability,
      foldCount: c.foldCount,
      durationMs: c.durationMs,
    })),
    trials,
    sensitivity,
    warnings,
    eliminatedReasons,
    recommendationStatus: status,
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? schedule.timeline.at(-1) ?? null,
    researchStrategyVersion: input.researchStrategyVersion ?? RESEARCH_STRATEGY_VERSION,
    portfolioStrategyVersion: input.portfolioStrategyVersion ?? PORTFOLIO_STRATEGY_VERSION,
    trendConfigVersion: TREND_CONFIG_VERSION,
    seed,
    completedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

const JOINT_OBJECTIVE_WEIGHTS_VALUES = { foldDispersion: 0.35, worstFoldDrawdown: 0.5, costFragility: 0.25, parameterSensitivity: 0.2, pairStability: 0.1 };

interface CostMetric {
  slippageBps: number;
  totalReturnPct: number;
  sharpe: number | null;
  maxDrawdownPct: number;
  tradeCount: number;
  costShareOfGrossPnl: number | null;
}

function aggregate(foldMetrics: FoldEval[]): TrialMetric {
  const objectives = foldMetrics.map((f) => f.objective);
  const returns = foldMetrics.map((f) => f.totalReturnPct);
  const sharpes = foldMetrics.filter((f) => f.sharpe !== null).map((f) => f.sharpe!);
  const winRates = foldMetrics.filter((f) => f.winRate !== null).map((f) => f.winRate!);
  return {
    objective: median(objectives),
    totalReturnPct: median(returns),
    sharpe: sharpes.length ? median(sharpes) : null,
    maxDrawdownPct: Math.max(...foldMetrics.map((f) => Math.abs(f.maxDrawdownPct)), 0),
    tradeCount: foldMetrics.reduce((s, f) => s + f.tradeCount, 0),
    winRate: winRates.length ? median(winRates) : null,
  };
}

function foldScoreDispersion(scores: number[]): number {
  if (scores.length < 2) return 0;
  const sorted = [...scores].sort((a, b) => a - b);
  const plow = sorted[Math.floor((sorted.length - 1) * 0.25)] ?? 0;
  const phigh = sorted[Math.floor((sorted.length - 1) * 0.75)] ?? 0;
  return (phigh - plow) / (1 + Math.abs(median(sorted)));
}

function costFragilityScore(base: CostMetric, extreme: CostMetric): number {
  const baseScore = selectionObjective2(base.sharpe, base.maxDrawdownPct, base.tradeCount);
  const extremeScore = selectionObjective2(extreme.sharpe, extreme.maxDrawdownPct, extreme.tradeCount);
  return Math.max(0, baseScore - extremeScore);
}

function selectionObjective2(sharpe: number | null, maxDrawdownPct: number, tradeCount: number): number {
  const s = sharpe ?? 0;
  const tradePenalty = tradeCount < 10 ? (10 - tradeCount) * 0.05 : 0;
  return s - Math.abs(maxDrawdownPct) / 100 - tradePenalty;
}

function failsHard(input: {
  validFoldCount: number; minValidFolds: number; tradeCount: number; minTrades: number;
  maxDrawdownPct: number; maxDrawdownLimit: number; extremeTradeCount: number; pairCount: number; minPairCount: number;
}): string | null {
  if (input.validFoldCount < input.minValidFolds) return `有效折 ${input.validFoldCount} < 要求 ${input.minValidFolds}`;
  if (input.tradeCount < input.minTrades) return `验证交易数 ${input.tradeCount} < 最低 ${input.minTrades}`;
  if (Math.abs(input.maxDrawdownPct) > input.maxDrawdownLimit) return `最大回撤 ${input.maxDrawdownPct.toFixed(1)}% 超过限制 ${input.maxDrawdownLimit}%`;
  if (input.extremeTradeCount < 1) return '极端成本场景下无交易，成本脆弱';
  if (input.pairCount < input.minPairCount) return `可用配对 ${input.pairCount} < 最低 ${input.minPairCount}`;
  return null;
}

/** 将 lookback / overlap 轴钳到嵌套折可容纳的历史长度，兼容旧请求中的过长轴与当前 2–3 天默认轴。 */
function fitResearchAxesToHistory(input: {
  axes: ResearchOptimizationAxis[];
  base: ResearchConfig;
  feasibleLookback: number;
  warnings: string[];
}): { researchAxes: ResearchOptimizationAxis[]; baseResearchConfig: ResearchConfig; requiredResearchBars: number } {
  const researchAxes = input.axes.map((axis) => ({ ...axis }));
  let baseResearchConfig = { ...input.base };
  const lookbackAxis = researchAxes.find((axis) => axis.key === 'lookbackBars');
  if (lookbackAxis) {
    const step = Math.max(1, lookbackAxis.step);
    let max = lookbackAxis.min;
    for (let value = lookbackAxis.min; value <= Math.min(lookbackAxis.max, input.feasibleLookback) + 1e-9; value += step) {
      max = value;
    }
    if (max < lookbackAxis.max) {
      input.warnings.push(
        `已按可用历史将 lookbackBars 上限从 ${lookbackAxis.max} 钳制到 ${max}` +
        `（约 ${(max / BARS_PER_DAY).toFixed(1)} 天；第 0 折最多 ${input.feasibleLookback} 根）`,
      );
      lookbackAxis.max = max;
    }
    if (baseResearchConfig.lookbackBars > lookbackAxis.max) {
      baseResearchConfig = { ...baseResearchConfig, lookbackBars: lookbackAxis.max };
    }
  } else if (baseResearchConfig.lookbackBars > input.feasibleLookback && input.feasibleLookback > 0) {
    input.warnings.push(
      `已按可用历史将 base lookbackBars 从 ${baseResearchConfig.lookbackBars} 钳制到 ${input.feasibleLookback}`,
    );
    baseResearchConfig = { ...baseResearchConfig, lookbackBars: input.feasibleLookback };
  }

  const effectiveLookback = lookbackAxis ? lookbackAxis.max : baseResearchConfig.lookbackBars;
  const overlapAxis = researchAxes.find((axis) => axis.key === 'minOverlapBars');
  if (overlapAxis) {
    const maxLag = researchAxes.find((axis) => axis.key === 'maxLagBars')?.max ?? baseResearchConfig.maxLagBars;
    const overlapCap = Math.max(1, effectiveLookback - maxLag - 2);
    if (overlapAxis.max > overlapCap) {
      const step = Math.max(1, overlapAxis.step);
      let max = overlapAxis.min;
      for (let value = overlapAxis.min; value <= Math.min(overlapAxis.max, overlapCap) + 1e-9; value += step) {
        max = value;
      }
      if (max < overlapAxis.min) max = Math.min(overlapAxis.min, overlapCap);
      overlapAxis.max = Math.max(overlapAxis.min, Math.min(overlapAxis.max, max));
      if (overlapAxis.min > overlapAxis.max) overlapAxis.min = overlapAxis.max;
    }
    if (baseResearchConfig.minOverlapBars > overlapAxis.max) {
      baseResearchConfig = { ...baseResearchConfig, minOverlapBars: overlapAxis.max };
    }
  }

  const requiredResearchBars = lookbackAxis ? lookbackAxis.max : baseResearchConfig.lookbackBars;
  return { researchAxes, baseResearchConfig, requiredResearchBars };
}

function failedResult(input: JointOptimizationInput, seed: number, reason: string, reportProgress?: (f: number, s: JointOptimizationStage, d?: Record<string, unknown>) => void, status: JointOptimizationResult['recommendationStatus'] = 'failed'): JointOptimizationResult {
  reportProgress?.(1, 'failed', { reason });
  return {
    mode: 'joint',
    bestResearchConfig: null, bestBacktestConfig: null, bestResearchCandidateIndex: null,
    bestValidation: null, test: null, folds: [], costScenarios: [], researchCandidates: [],
    trials: [], sensitivity: { axes: [] }, warnings: [reason], eliminatedReasons: [reason],
    recommendationStatus: status,
    datasetVersion: input.datasetVersion ?? null, dataCutoff: input.dataCutoff ?? null,
    researchStrategyVersion: input.researchStrategyVersion ?? RESEARCH_STRATEGY_VERSION,
    portfolioStrategyVersion: input.portfolioStrategyVersion ?? PORTFOLIO_STRATEGY_VERSION,
    trendConfigVersion: TREND_CONFIG_VERSION, seed, completedAt: new Date().toISOString(),
  };
}

function searchTradeParams(
  cand: CandPair,
  evalFn: (params: Record<string, number>) => TradeEval,
  axes: OptimizationAxis[],
  budget: number,
  seed: number,
  baseConfig: PortfolioBacktestConfig,
  checkAbort: () => void,
): { bestParams: Record<string, number>; bestValidation: TrialMetric; bestFolds: FoldEval[]; trials: JointOptimizationTrial[] } {
  const rng = createRng(seed);
  const cache = new Map<string, TradeEval>();
  const trials: JointOptimizationTrial[] = [];
  let index = 0;

  const evaluate = (params: Record<string, number>): TradeEval => {
    checkAbort();
    const key = signatureOf(axes, params);
    const cached = cache.get(key);
    if (cached) return cached;
    const result = evalFn(params);
    cache.set(key, result);
    trials.push({ index: index++, researchCandidateIndex: cand.index, params: { ...params }, validation: result.validation, foldMetrics: result.foldMetrics.map((f) => ({ ...f })), durationMs: 1, cacheHit: false });
    return result;
  };

  const sampleCount = Math.max(10, Math.floor(budget * 0.7));
  const descentBudget = Math.max(budget - sampleCount, 0);
  const defaults = axisDefaults(axes);
  let best: { params: Record<string, number>; eval: TradeEval } = { params: defaults, eval: evaluate(defaults) };

  for (let s = 0; s < sampleCount; s += 1) {
    const params: Record<string, number> = {};
    for (const axis of axes) {
      const span = axis.max - axis.min;
      params[axis.key] = clampValue(axis, axis.min + rng.next() * span);
    }
    const ev = evaluate(params);
    if (ev.validation.objective > best.eval.validation.objective) best = { params, eval: ev };
  }

  // 坐标下降
  let improved = true;
  let descentUsed = 0;
  while (improved && descentUsed < descentBudget) {
    improved = false;
    for (const axis of axes) {
      if (descentUsed >= descentBudget) break;
      const current = best.params[axis.key] ?? axisDefault(axis);
      for (const delta of [axis.step, -axis.step]) {
        if (descentUsed >= descentBudget) break;
        const candidate = { ...best.params, [axis.key]: clampValue(axis, current + delta) };
        const ev = evaluate(candidate);
        descentUsed += 1;
        if (ev.validation.objective > best.eval.validation.objective) { best = { params: candidate, eval: ev }; improved = true; }
      }
    }
  }
  void baseConfig;
  return { bestParams: best.params, bestValidation: best.eval.validation, bestFolds: best.eval.foldMetrics, trials };
}

function axisDefault(axis: OptimizationAxis): number {
  return clampValue(axis, (axis.min + axis.max) / 2);
}
function axisDefaults(axes: OptimizationAxis[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const axis of axes) out[axis.key] = axisDefault(axis);
  return out;
}
function signatureOf(axes: OptimizationAxis[], params: Record<string, number>): string {
  return axes.map((a) => `${a.key}=${clampValue(a, params[a.key] ?? axisDefault(a))}`).join('|');
}


function runCostScenario(
  cand: CandPair,
  bestParams: Record<string, number>,
  slippageBps: number,
  schedule: SplitSchedule,
  devContext: ReturnType<typeof buildBacktestContext>,
  input: JointOptimizationInput,
  researchFor: (config: ResearchConfig, fold: { researchEnd: number }) => { pairs: Parameters<typeof runPortfolioBacktest>[0]['pairs']; selectedPairCount: number; pairStability: number },
): CostMetric {
  const config = { ...applyParams(input.baseBacktestConfig, bestParams, input.tradeAxes), slippageBps };
  const foldTradeCounts: number[] = [];
  const foldReturns: number[] = [];
  const foldSharpes: Array<number | null> = [];
  const foldDrawdowns: number[] = [];
  const foldCostShare: Array<number | null> = [];
  for (const fold of schedule.folds) {
    const { pairs } = researchFor(cand.config, fold);
    const metrics = runPortfolioBacktest({ pairs, series: input.series, context: devContext, config, window: { start: fold.validationStart, end: fold.validationEnd }, datasetVersion: input.datasetVersion, dataCutoff: schedule.finalTest.start }).metrics;
    foldTradeCounts.push(metrics.tradeCount);
    foldReturns.push(metrics.totalReturnPct);
    foldSharpes.push(metrics.sharpe);
    foldDrawdowns.push(metrics.maxDrawdownPct);
    foldCostShare.push(metrics.costShareOfGrossPnl);
  }
  return {
    slippageBps,
    totalReturnPct: median(foldReturns),
    sharpe: foldSharpes.some((s) => s !== null) ? median(foldSharpes.filter((s) => s !== null) as number[]) : null,
    maxDrawdownPct: Math.max(...foldDrawdowns, 0),
    tradeCount: foldTradeCounts.reduce((a, b) => a + b, 0),
    costShareOfGrossPnl: foldCostShare.some((c) => c !== null) ? median(foldCostShare.filter((c) => c !== null) as number[]) : null,
  };
}

function computeSensitivity(cand: CandPair, bestParams: Record<string, number>, evalFn: (p: Record<string, number>) => TradeEval, axes: OptimizationAxis[]): number {
  const center = evalFn(bestParams).validation.objective;
  const spans: number[] = [];
  for (const axis of axes) {
    const current = bestParams[axis.key] ?? axisDefault(axis);
    for (const delta of [axis.step, -axis.step]) {
      const neighbor = { ...bestParams, [axis.key]: clampValue(axis, current + delta) };
      spans.push(Math.abs(center - evalFn(neighbor).validation.objective));
    }
  }
  return spans.length ? median(spans) : 0;
}

interface CandidateEval {
  bestParams: Record<string, number>;
  bestValidation: TrialMetric;
  bestFolds: FoldEval[];
  robust: number;
  costScenarios: CostMetric[];
  sensitivity: number;
  pairStability: number;
  eliminated: string | null;
  trials: JointOptimizationTrial[];
}

function buildSensitivity(
  cand: CandPair,
  ev: CandidateEval,
  schedule: SplitSchedule,
  devContext: ReturnType<typeof buildBacktestContext>,
  input: JointOptimizationInput,
  researchFor: (config: ResearchConfig, fold: { researchEnd: number }) => { pairs: Parameters<typeof runPortfolioBacktest>[0]['pairs']; selectedPairCount: number; pairStability: number },
): OptimizationSensitivity {
  const axes: OptimizationSensitivity['axes'] = [];
  const evalFn = (params: Record<string, number>): TradeEval => {
    const config = applyParams(input.baseBacktestConfig, params, input.tradeAxes);
    const foldMetrics: FoldEval[] = [];
    for (const fold of schedule.folds) {
      const { pairs } = researchFor(cand.config, fold);
      const metrics = runPortfolioBacktest({ pairs, series: input.series, context: devContext, config, window: { start: fold.validationStart, end: fold.validationEnd }, datasetVersion: input.datasetVersion, dataCutoff: schedule.finalTest.start }).metrics;
      foldMetrics.push({ foldIndex: fold.index, researchCutoff: fold.researchEnd, validationStart: fold.validationStart, validationEnd: fold.validationEnd, objective: selectionObjective(metrics), totalReturnPct: metrics.totalReturnPct, sharpe: metrics.sharpe, maxDrawdownPct: metrics.maxDrawdownPct, tradeCount: metrics.tradeCount, winRate: metrics.winRate });
    }
    return { validation: aggregate(foldMetrics), foldMetrics };
  };
  for (const axis of input.tradeAxes) {
    const center = ev.bestParams[axis.key] ?? axisDefault(axis);
    const values: number[] = [];
    for (const delta of [-axis.step, 0, axis.step]) {
      const v = clampValue(axis, center + delta);
      if (!values.includes(v)) values.push(v);
    }
    values.sort((a, b) => a - b);
    const metrics = values.map((value) => {
      const params = { ...ev.bestParams, [axis.key]: value };
      const v = evalFn(params).validation;
      return { value, objective: v.objective, tradeCount: v.tradeCount, totalReturnPct: v.totalReturnPct };
    });
    const objectives = metrics.map((m) => m.objective);
    const bestInAxis = objectives.indexOf(Math.max(...objectives));
    const span = Math.max(...objectives) - Math.min(...objectives);
    axes.push({ key: axis.key, values, metrics, bestIndex: bestInAxis, isSensitive: span > 0.2, isPlateau: span <= 0.2, recommendedMin: metrics[0]!.value, recommendedMax: metrics.at(-1)!.value });
  }
  return { axes };
}

// ---------------------------------------------------------------------------
// 预算估算（§6.3 / §18：启动前可估算、超预算拒绝）
// ---------------------------------------------------------------------------

import { JOINT_BUDGET_PRESETS, MAX_RESEARCH_CANDIDATES, MAX_SHORTLISTED_CANDIDATES, MAX_TRADE_TRIALS_PER_CANDIDATE } from '../../../shared/constants.js';
import type { JointOptimizationBudgetEstimate, JointOptimizationValidation } from '../../../shared/types.js';

export function estimateJointBudget(
  mode: 'joint' | 'trade_only',
  preset: keyof typeof JOINT_BUDGET_PRESETS,
  validation?: Partial<JointOptimizationValidation>,
): JointOptimizationBudgetEstimate {
  const p = JOINT_BUDGET_PRESETS[preset];
  const innerFolds = Math.max(1, Math.trunc(validation?.innerFolds ?? p.innerFolds));
  const costScenarios = 3;
  const maxResearchCandidates = Math.min(MAX_RESEARCH_CANDIDATES, p.maxResearchCandidates);
  const shortlistedCandidates = Math.min(MAX_SHORTLISTED_CANDIDATES, p.shortlistedCandidates);
  const tradeTrialsPerCandidate = Math.min(MAX_TRADE_TRIALS_PER_CANDIDATE, p.tradeTrialsPerCandidate);
  const estimatedBacktests = mode === 'joint'
    ? shortlistedCandidates * tradeTrialsPerCandidate * innerFolds * costScenarios
    : tradeTrialsPerCandidate;
  return {
    preset,
    maxResearchCandidates,
    shortlistedCandidates,
    tradeTrialsPerCandidate,
    innerFolds,
    costScenarios,
    estimatedBacktests,
    allowed: maxResearchCandidates <= MAX_RESEARCH_CANDIDATES && shortlistedCandidates <= MAX_SHORTLISTED_CANDIDATES && tradeTrialsPerCandidate <= MAX_TRADE_TRIALS_PER_CANDIDATE,
    reason: maxResearchCandidates > MAX_RESEARCH_CANDIDATES ? '研究候选超过上限' : shortlistedCandidates > MAX_SHORTLISTED_CANDIDATES ? '入围候选超过上限' : tradeTrialsPerCandidate > MAX_TRADE_TRIALS_PER_CANDIDATE ? '交易 trials 超过上限' : undefined,
  };
}
