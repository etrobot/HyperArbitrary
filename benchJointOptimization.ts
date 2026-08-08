/**
 * 联合优化基准：在合成行情上测量 quick/standard 预算的 wall time、候选与 trial 规模。
 * 不编造固定秒数阈值；先在目标机器跑出再固化。
 *
 * 用法：pnpm exec tsx benchJointOptimization.ts
 */
import { performance } from 'node:perf_hooks';
import { runJointOptimization } from './backend/src/optimization/jointOptimizer.js';
import { DEFAULT_PORTFOLIO_CONFIG } from './backend/src/backtest/portfolioEngine.js';
import { DEFAULT_RESEARCH_AXES, DEFAULT_SEARCH_AXES } from './backend/src/optimization/searchSpace.js';
import type { ResearchConfig } from './shared/types.js';
import { BAR, lagPair, makeBars, makeFunding } from './test/helpers.js';

const BARS = 2200;

function makeSeries(symbolCount: number) {
  const lr = Array.from({ length: BARS }, (_, i) => Math.sin(i * 0.61) * 0.02 + Math.sin(i * 0.17) * 0.006);
  const series = [];
  for (let i = 0; i < symbolCount; i += 1) {
    const symbol = `S${i}`;
    const returns = i === 0 ? lr : lagPair(lr, (i % 5) + 1);
    series.push({ symbol, bars: makeBars(symbol, returns), funding: makeFunding(symbol, BARS) });
  }
  return series;
}

const baseResearchConfig: ResearchConfig = {
  lookbackBars: 400, maxLagBars: 24, minOverlapBars: 96, trainRatio: 0.6, fdrQ: 0.2, permutations: 20, maxPairs: 8, minLagEdge: 0,
};

const budgets = {
  quick: { maxResearchCandidates: 4, shortlistedCandidates: 2, tradeTrialsPerCandidate: 8, innerFolds: 2 },
  standard: { maxResearchCandidates: 6, shortlistedCandidates: 3, tradeTrialsPerCandidate: 16, innerFolds: 3 },
} as const;

for (const symbolCount of [6, 10]) {
  for (const [preset, budget] of Object.entries(budgets)) {
    const series = makeSeries(symbolCount);
    const started = performance.now();
    const memBefore = process.memoryUsage();
    const result = runJointOptimization({
      series,
      baseResearchConfig,
      baseBacktestConfig: { ...DEFAULT_PORTFOLIO_CONFIG, feeRate: 0.0001, costFloorMultiple: 1, signalZ: 1.2, positionPct: 0.25, maxPositions: 4 },
      researchAxes: DEFAULT_RESEARCH_AXES.filter((axis) => axis.key === 'lookbackBars' || axis.key === 'fdrQ' || axis.key === 'maxPairs'),
      tradeAxes: DEFAULT_SEARCH_AXES.filter((axis) => axis.key === 'signalZ' || axis.key === 'positionPct' || axis.key === 'maxHoldBars'),
      validation: { innerFolds: budget.innerFolds, finalTestRatio: 0.2, minValidFolds: 1 },
      costScenariosBps: [0, 2, 5],
      budget,
      seed: 7,
      datasetVersion: `bench-joint-${symbolCount}-${preset}`,
      dataCutoff: BARS * BAR,
    });
    const durationMs = performance.now() - started;
    const memAfter = process.memoryUsage();
    console.log(JSON.stringify({
      preset,
      symbolCount,
      bars: BARS,
      recommendationStatus: result.recommendationStatus,
      researchCandidates: result.researchCandidates.length,
      shortlisted: result.researchCandidates.filter((c) => c.status === 'optimized').length,
      trials: result.trials.length,
      folds: result.folds.length,
      costScenarios: result.costScenarios.length,
      durationMs: Number(durationMs.toFixed(1)),
      heapUsedDeltaMb: Number(((memAfter.heapUsed - memBefore.heapUsed) / 1024 / 1024).toFixed(2)),
      rssMb: Number((memAfter.rss / 1024 / 1024).toFixed(1)),
      resultJsonBytes: Buffer.byteLength(JSON.stringify(result)),
    }));
  }
}
