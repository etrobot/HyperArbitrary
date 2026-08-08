import assert from 'node:assert/strict';
import { test } from 'node:test';
import { costFragility, failsHardConstraints, foldScoreDispersion, minTradesByDays, parameterSensitivity, pairStabilityScore, recommendationStatus, robustScore } from '../backend/src/optimization/objective.js';

test('稳健目标：惩罚离散度、回撤与成本脆弱度', () => {
  const stable = robustScore({ baseScores: [2, 2.1, 2.05], worstFoldDrawdown: 5, costFragility: 0.2, parameterSensitivity: 0.1, pairStability: 0.8 });
  const volatile = robustScore({ baseScores: [-1, 3, 2.5], worstFoldDrawdown: 30, costFragility: 1.5, parameterSensitivity: 0.8, pairStability: 0.2 });
  assert.ok(stable.robustScore > volatile.robustScore);
  assert.ok(Number.isFinite(stable.robustScore));
});

test('成本脆弱度衡量基准到极端的目标下降', () => {
  const base = { slippageBps: 0, totalReturnPct: 10, sharpe: 2, maxDrawdownPct: 5, tradeCount: 50, costShareOfGrossPnl: null };
  const extreme = { slippageBps: 5, totalReturnPct: -5, sharpe: -0.5, maxDrawdownPct: 30, tradeCount: 2, costShareOfGrossPnl: null };
  assert.ok(costFragility(base, extreme) > 0);
  assert.equal(costFragility(base, base), 0);
});

test('硬约束淘汰候选', () => {
  const ok = failsHardConstraints({ validFoldCount: 3, minValidFolds: 2, tradeCount: 40, minTrades: 10, maxDrawdownPct: 10, maxDrawdownLimit: 40, extremeScenarioTradeCount: 5, pairCount: 3, minPairCount: 1 });
  assert.equal(ok, null);
  const lowTrades = failsHardConstraints({ validFoldCount: 3, minValidFolds: 2, tradeCount: 3, minTrades: 10, maxDrawdownPct: 10, maxDrawdownLimit: 40, extremeScenarioTradeCount: 5, pairCount: 3, minPairCount: 1 });
  assert.ok(lowTrades!.includes('交易数'));
  const dd = failsHardConstraints({ validFoldCount: 3, minValidFolds: 2, tradeCount: 40, minTrades: 10, maxDrawdownPct: 60, maxDrawdownLimit: 40, extremeScenarioTradeCount: 5, pairCount: 3, minPairCount: 1 });
  assert.ok(dd!.includes('回撤'));
});

test('最低交易数按天数归一', () => {
  assert.equal(minTradesByDays(1), 10);
  assert.ok(minTradesByDays(10) > minTradesByDays(1));
});

test('推荐状态', () => {
  const test = { objective: 1, totalReturnPct: 5, sharpe: 1, maxDrawdownPct: 10, tradeCount: 20, winRate: 0.5 };
  assert.equal(recommendationStatus({ validFoldCount: 3, minValidFolds: 2, test, eliminatedReason: null, warnings: [], computationalFailure: false }), 'recommended');
  assert.equal(recommendationStatus({ validFoldCount: 3, minValidFolds: 2, test, eliminatedReason: null, warnings: ['注意'], computationalFailure: false }), 'watch');
  assert.equal(recommendationStatus({ validFoldCount: 3, minValidFolds: 2, test, eliminatedReason: '回撤超标', warnings: [], computationalFailure: false }), 'not_recommended');
  assert.equal(recommendationStatus({ validFoldCount: 1, minValidFolds: 2, test, eliminatedReason: null, warnings: [], computationalFailure: false }), 'insufficient_data');
  assert.equal(recommendationStatus({ validFoldCount: 3, minValidFolds: 2, test, eliminatedReason: null, warnings: [], computationalFailure: true }), 'failed');
});

test('辅助指标', () => {
  assert.equal(pairStabilityScore(1, 1, 1), 1);
  assert.ok(parameterSensitivity([{ value: 1, objective: 0 }, { value: 2, objective: 2 }]) > 0);
  assert.ok(foldScoreDispersion([1, 1, 1]) <= 0.001);
});
