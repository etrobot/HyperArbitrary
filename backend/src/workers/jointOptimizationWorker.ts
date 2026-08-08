import { parentPort } from 'node:worker_threads';
import type { JointOptimizationStage, OptimizationAxis, PortfolioBacktestConfig, ResearchConfig, ResearchOptimizationAxis } from '../../../shared/types.js';
import type { ResearchSeries } from '../research/engine.js';
import type { JointOptimizationInput } from '../optimization/jointOptimizer.js';

const { runJointOptimization } = import.meta.url.endsWith('.ts')
  ? await import('tsx/esm/api').then(({ tsImport }) => tsImport('../optimization/jointOptimizer.js', import.meta.url))
  : await import('../optimization/jointOptimizer.js');

if (!parentPort) throw new Error('jointOptimizationWorker 必须在 Worker 中运行');
parentPort.on('message', (message: {
  series: ResearchSeries[];
  baseResearchConfig: ResearchConfig;
  baseBacktestConfig: PortfolioBacktestConfig;
  researchAxes: ResearchOptimizationAxis[];
  tradeAxes: OptimizationAxis[];
  validation: JointOptimizationInput['validation'];
  costScenariosBps?: number[];
  budget: JointOptimizationInput['budget'];
  seed?: number;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  researchStrategyVersion?: string;
  portfolioStrategyVersion?: string;
  cancelBuffer: SharedArrayBuffer;
}) => {
  try {
    const cancelled = new Int32Array(message.cancelBuffer);
    const result = runJointOptimization({
      series: message.series,
      baseResearchConfig: message.baseResearchConfig,
      baseBacktestConfig: message.baseBacktestConfig,
      researchAxes: message.researchAxes,
      tradeAxes: message.tradeAxes,
      validation: message.validation,
      costScenariosBps: message.costScenariosBps,
      budget: message.budget,
      seed: message.seed,
      datasetVersion: message.datasetVersion,
      dataCutoff: message.dataCutoff,
      researchStrategyVersion: message.researchStrategyVersion,
      portfolioStrategyVersion: message.portfolioStrategyVersion,
      shouldAbort: () => Atomics.load(cancelled, 0) === 1,
      progress: (fraction: number, stage: JointOptimizationStage) => parentPort!.postMessage({ type: 'progress', progress: fraction, stage }),
    });
    parentPort!.postMessage({ ok: true, result });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
