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
