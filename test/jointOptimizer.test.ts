import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runJointOptimization } from '../backend/src/optimization/jointOptimizer.js';
import { buildSplitSchedule } from '../backend/src/optimization/timeSeriesSplitter.js';
import { DEFAULT_PORTFOLIO_CONFIG } from '../backend/src/backtest/portfolioEngine.js';
import { DEFAULT_SEARCH_AXES } from '../backend/src/optimization/searchSpace.js';
import type { ResearchConfig, ResearchOptimizationAxis } from '../shared/types.js';
import { BAR, lagPair, makeBars, makeFunding } from './helpers.js';

const BARS = 1600;

function leaderReturns(): number[] {
  return Array.from({ length: BARS }, (_, i) => Math.sin(i * 0.61) * 0.02 + Math.sin(i * 0.17) * 0.006);
}

function buildSeries(shuffleTestWindow = false): { series: Array<{ symbol: string; bars: ReturnType<typeof makeBars>; funding: ReturnType<typeof makeFunding> }>; timestamps: number[]; testStart: number } {
  const lr = leaderReturns();
  const f1 = lagPair(lr, 2);
  const f2 = lagPair(lr, 3);
  const series = [
    { symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', BARS) },
    { symbol: 'B', bars: makeBars('B', f1), funding: makeFunding('B', BARS) },
    { symbol: 'C', bars: makeBars('C', lr), funding: makeFunding('C', BARS) },
    { symbol: 'D', bars: makeBars('D', f2), funding: makeFunding('D', BARS) },
  ];
  const timestamps = Array.from({ length: BARS }, (_, i) => i * BAR);
  // 计算最终测试窗起点，用于隔离测试
  const schedule = buildSplitSchedule(timestamps, { innerFolds: 2, finalTestRatio: 0.2, requiredResearchBars: 400 });
  const testStart = schedule.finalTest.start;
  if (shuffleTestWindow) {
    // 篡改最终测试窗价格：不影响任何选择
    const startIdx = Math.round(testStart / BAR);
    for (const s of series) {
      for (let i = startIdx; i < s.bars.length; i += 1) {
        const bar = s.bars[i]!;
        bar.open *= 1.05; bar.close *= 1.05; bar.high *= 1.05; bar.low *= 1.05;
      }
    }
  }
  return { series, timestamps, testStart };
}

function config(): { baseResearchConfig: ResearchConfig; researchAxes: ResearchOptimizationAxis[] } {
  const baseResearchConfig: ResearchConfig = {
    lookbackBars: 300, maxLagBars: 24, minOverlapBars: 48, trainRatio: 0.6, fdrQ: 0.2, permutations: 20, maxPairs: 5, minLagEdge: 0,
  };
  const researchAxes: ResearchOptimizationAxis[] = [
    { key: 'lookbackBars', min: 300, max: 400, step: 50, integer: true },
    { key: 'fdrQ', candidates: [0.05, 0.2], min: 0.05, max: 0.2, step: 0.05 },
  ];
  return { baseResearchConfig, researchAxes };
}

function runWith(seed: number, shuffleTestWindow = false) {
  const { series } = buildSeries(shuffleTestWindow);
  const { baseResearchConfig, researchAxes } = config();
  const baseBacktestConfig = { ...DEFAULT_PORTFOLIO_CONFIG, initialCapital: 100_000, feeRate: 0.0001, costFloorMultiple: 1, signalZ: 1.0, positionPct: 0.3, maxPositions: 5, leverage: 2, maxSymbolExposurePct: 0.5, grossNotionalPct: 3 };
  return runJointOptimization({
    series,
    baseResearchConfig,
    baseBacktestConfig,
    researchAxes,
    tradeAxes: DEFAULT_SEARCH_AXES.filter((a) => a.key === 'signalZ' || a.key === 'positionPct'),
    validation: { innerFolds: 2, finalTestRatio: 0.2, minValidFolds: 1 },
    costScenariosBps: [0, 2, 5],
    budget: { maxResearchCandidates: 4, shortlistedCandidates: 2, tradeTrialsPerCandidate: 6 },
    seed,
  });
}

test('联合优化返回完整审计结果；同 seed 可复现', { timeout: 120_000 }, () => {
  const a = runWith(7);
  const b = runWith(7);
  assert.ok(a.recommendationStatus.length > 0);
  assert.ok(a.researchCandidates.length > 0);
  assert.ok(a.trials.length > 0);
  assert.ok(a.costScenarios.length >= 3);
  assert.ok(a.folds.length <= 2);
  // 确定性：同 seed 同数据 -> 同选择
  assert.equal(a.bestResearchCandidateIndex, b.bestResearchCandidateIndex);
  if (a.bestBacktestConfig && b.bestBacktestConfig) {
    assert.deepEqual(a.bestBacktestConfig.signalZ, b.bestBacktestConfig.signalZ);
    assert.deepEqual(a.bestBacktestConfig.positionPct, b.bestBacktestConfig.positionPct);
  }
  assert.ok(a.mode === 'joint');
  assert.equal(a.datasetVersion, null);
});

test('篡改最终测试窗价格不改变选择', { timeout: 120_000 }, () => {
  const clean = runWith(11);
  const tampered = runWith(11, true);
  assert.equal(tampered.bestResearchCandidateIndex, clean.bestResearchCandidateIndex);
  if (clean.bestBacktestConfig && tampered.bestBacktestConfig) {
    assert.deepEqual(tampered.bestBacktestConfig.signalZ, clean.bestBacktestConfig.signalZ);
    assert.deepEqual(tampered.bestBacktestConfig.positionPct, clean.bestBacktestConfig.positionPct);
  }
});

test('数据不足时返回明确错误而非输出推荐', { timeout: 60_000 }, () => {
  const { series } = buildSeries();
  const shortSeries = series.map((s) => ({ symbol: s.symbol, bars: s.bars.slice(0, 200), funding: s.funding }));
  const { baseResearchConfig, researchAxes } = config();
  const result = runJointOptimization({
    series: shortSeries,
    baseResearchConfig,
    baseBacktestConfig: { ...DEFAULT_PORTFOLIO_CONFIG, initialCapital: 100_000, feeRate: 0.0001, costFloorMultiple: 1 },
    researchAxes,
    tradeAxes: DEFAULT_SEARCH_AXES.filter((a) => a.key === 'signalZ'),
    validation: { innerFolds: 2, finalTestRatio: 0.2, minValidFolds: 1 },
    budget: { maxResearchCandidates: 4, shortlistedCandidates: 2, tradeTrialsPerCandidate: 4 },
    seed: 7,
  });
  assert.equal(result.recommendationStatus, 'insufficient_data');
  assert.ok(result.warnings.length > 0);
  assert.equal(result.bestResearchConfig, null);
});

test('数据折充足但没有候选通过时返回 not_recommended', { timeout: 60_000 }, () => {
  const { series } = buildSeries();
  const { baseResearchConfig, researchAxes } = config();
  const result = runJointOptimization({
    series,
    baseResearchConfig: { ...baseResearchConfig, minLagEdge: 2 },
    baseBacktestConfig: { ...DEFAULT_PORTFOLIO_CONFIG, initialCapital: 100_000, feeRate: 0.0001, costFloorMultiple: 1 },
    researchAxes: researchAxes.filter((axis) => axis.key !== 'fdrQ'),
    tradeAxes: DEFAULT_SEARCH_AXES.filter((axis) => axis.key === 'signalZ'),
    validation: { innerFolds: 2, finalTestRatio: 0.2, minValidFolds: 1 },
    budget: { maxResearchCandidates: 2, shortlistedCandidates: 1, tradeTrialsPerCandidate: 4 },
    seed: 7,
  });
  assert.ok(result.researchCandidates.length > 0);
  assert.equal(result.bestResearchConfig, null);
  assert.equal(result.recommendationStatus, 'not_recommended');
});
