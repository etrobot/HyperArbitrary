/**
 * 寻优目标函数与样本隔离（§10.4）。
 *
 * 参数选择只依据「样本外」目标；样本内只做参照。目标函数把 Sharpe 作为主项，
 * 对最大回撤与交易数不足给予惩罚，避免寻优选中「高 Sharpe 但交易寥寥」或
 * 「高回撤」的尖峰组合。
 */
import type { PortfolioMetrics, TrialMetric } from '../../../shared/types.js';

export function trialMetric(m: PortfolioMetrics): TrialMetric {
  return {
    objective: selectionObjective(m),
    totalReturnPct: m.totalReturnPct,
    sharpe: m.sharpe,
    maxDrawdownPct: m.maxDrawdownPct,
    tradeCount: m.tradeCount,
    winRate: m.winRate,
  };
}

export function selectionObjective(m: PortfolioMetrics): number {
  const sharpe = m.sharpe ?? 0;
  const tradePenalty = m.tradeCount < 10 ? (10 - m.tradeCount) * 0.05 : 0;
  const drawdownPenalty = Math.abs(m.maxDrawdownPct) / 100;
  return sharpe - drawdownPenalty - tradePenalty;
}

// ---------------------------------------------------------------------------
// 联合优化稳健目标与推荐规则（§8）
// ---------------------------------------------------------------------------

import { JOINT_OBJECTIVE_WEIGHTS } from '../../../shared/constants.js';
import type { CostScenarioMetric, JointRecommendationStatus } from '../../../shared/types.js';

export interface JointObjectiveComponents {
  baseScores: number[];
  foldDispersion: number;
  worstFoldDrawdown: number;
  costFragility: number;
  parameterSensitivity: number;
  pairStability: number;
  robustScore: number;
  validFoldCount: number;
  requiredFoldCount: number;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** 健壮离散度（IQR / (1 + median)），避免零分位导致的除零。 */
export function foldScoreDispersion(scores: number[]): number {
  if (scores.length < 2) return 0;
  const sorted = [...scores].sort((a, b) => a - b);
  const plow = sorted[Math.floor((sorted.length - 1) * 0.25)] ?? 0;
  const phigh = sorted[Math.floor((sorted.length - 1) * 0.75)] ?? 0;
  return (phigh - plow) / (1 + Math.abs(median(sorted)));
}

/** 成本脆弱度：基准到极端滑点目标下降幅度。 */
export function costFragility(base: CostScenarioMetric, extreme: CostScenarioMetric): number {
  const baseScore = selectionObjective2(base.sharpe, base.maxDrawdownPct, base.tradeCount);
  const extremeScore = selectionObjective2(extreme.sharpe, extreme.maxDrawdownPct, extreme.tradeCount);
  return Math.max(0, baseScore - extremeScore);
}

/** 参数敏感度：最佳点相邻参数的目标跨度（归一化）。 */
export function parameterSensitivity(metrics: readonly { value: number; objective: number }[]): number {
  if (metrics.length < 2) return 0;
  const objectives = metrics.map((m) => m.objective).sort((a, b) => a - b);
  const worst = objectives[0] ?? 0;
  const best = objectives.at(-1) ?? 0;
  return Math.abs(best - worst);
}

/** 配对稳定性：selection rate、方向一致性、lag 稳定性的归一化组合。 */
export function pairStabilityScore(selectionRate: number, signConsistency: number, lagStability: number): number {
  return 0.5 * clamp01(selectionRate) + 0.3 * clamp01(signConsistency) + 0.2 * clamp01(lagStability);
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function selectionObjective2(sharpe: number | null, maxDrawdownPct: number, tradeCount: number): number {
  const s = sharpe ?? 0;
  const tradePenalty = tradeCount < 10 ? (10 - tradeCount) * 0.05 : 0;
  return s - Math.abs(maxDrawdownPct) / 100 - tradePenalty;
}

/**
 * 稳健候选总分（§8.1）：
 * robustScore = median(baseScore) - w_disp*disp - w_dd*worstDD - w_cost*costFragility
 *               - w_sens*sensitivity + w_pair*pairStability
 */
export function robustScore(input: {
  baseScores: number[];
  worstFoldDrawdown: number;
  costFragility: number;
  parameterSensitivity: number;
  pairStability: number;
}): JointObjectiveComponents {
  const weights = JOINT_OBJECTIVE_WEIGHTS;
  const dispersion = foldScoreDispersion(input.baseScores);
  const baseMedian = median(input.baseScores);
  const robustScoreValue =
    baseMedian
    - weights.foldDispersion * dispersion
    - weights.worstFoldDrawdown * Math.abs(input.worstFoldDrawdown)
    - weights.costFragility * input.costFragility
    - weights.parameterSensitivity * input.parameterSensitivity
    + weights.pairStability * input.pairStability;
  return {
    baseScores: input.baseScores,
    foldDispersion: dispersion,
    worstFoldDrawdown: input.worstFoldDrawdown,
    costFragility: input.costFragility,
    parameterSensitivity: input.parameterSensitivity,
    pairStability: input.pairStability,
    robustScore: robustScoreValue,
    validFoldCount: input.baseScores.length,
    requiredFoldCount: input.baseScores.length,
  };
}

/** 硬约束（§8.2）：任一为 true 则候选不参与推荐。返回淘汰原因或 null。 */
export function failsHardConstraints(input: {
  validFoldCount: number;
  minValidFolds: number;
  tradeCount: number;
  minTrades: number;
  maxDrawdownPct: number;
  maxDrawdownLimit: number;
  extremeScenarioTradeCount: number;
  pairCount: number;
  minPairCount: number;
}): string | null {
  if (input.validFoldCount < input.minValidFolds) return `有效折 ${input.validFoldCount} < 要求 ${input.minValidFolds}`;
  if (input.tradeCount < input.minTrades) return `验证交易数 ${input.tradeCount} < 最低 ${input.minTrades}`;
  if (Math.abs(input.maxDrawdownPct) > input.maxDrawdownLimit) return `最大回撤 ${input.maxDrawdownPct.toFixed(1)}% 超过限制 ${input.maxDrawdownLimit}%`;
  if (input.extremeScenarioTradeCount < 1) return '极端成本场景下无交易，成本脆弱';
  if (input.pairCount < input.minPairCount) return `可用配对 ${input.pairCount} < 最低 ${input.minPairCount}`;
  return null;
}

/** 最低交易数按验证窗长度归一（§8.2）。 */
export function minTradesByDays(validationDays: number, minTradesPerDay = 2): number {
  return Math.max(10, Math.ceil(validationDays * minTradesPerDay));
}

/** 推荐状态（§8.3）。 */
export function recommendationStatus(input: {
  validFoldCount: number;
  minValidFolds: number;
  test: TrialMetric | null;
  eliminatedReason: string | null;
  warnings: string[];
  computationalFailure: boolean;
}): JointRecommendationStatus {
  if (input.computationalFailure) return 'failed';
  if (input.validFoldCount < input.minValidFolds) return 'insufficient_data';
  if (input.eliminatedReason) return 'not_recommended';
  if (!input.test || input.test.tradeCount < 1) return 'not_recommended';
  if (input.warnings.length > 0) return 'watch';
  return 'recommended';
}
