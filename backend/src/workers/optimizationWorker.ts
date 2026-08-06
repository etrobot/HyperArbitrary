import { parentPort } from 'node:worker_threads';
import type { OptimizationAxis, PairResearchResult, PortfolioBacktestConfig } from '../../../shared/types.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import type { OptimizerOptions } from '../optimization/optimizer.js';

const { runOptimization } = import.meta.url.endsWith('.ts')
  ? await import('tsx/esm/api').then(({ tsImport }) => tsImport('../optimization/optimizer.js', import.meta.url))
  : await import('../optimization/optimizer.js');

if (!parentPort) throw new Error('optimizationWorker 必须在 Worker 中运行');
parentPort.on('message', (message: { pairs: PairResearchResult[]; series: BacktestSeries[]; baseConfig: PortfolioBacktestConfig; axes: OptimizationAxis[]; strategyVersion?: string; datasetVersion?: string | null; dataCutoff?: number | null; options: OptimizerOptions; cancelBuffer: SharedArrayBuffer }) => {
  try {
    const cancelled = new Int32Array(message.cancelBuffer);
    const result = runOptimization({ pairs: message.pairs, series: message.series, baseConfig: message.baseConfig, axes: message.axes, seed: message.baseConfig.seed, strategyVersion: message.strategyVersion, datasetVersion: message.datasetVersion, dataCutoff: message.dataCutoff, options: { ...message.options, shouldAbort: () => Atomics.load(cancelled, 0) === 1, progress: (progress: number) => parentPort!.postMessage({ type: 'progress', progress }) } });
    parentPort!.postMessage({ ok: true, result });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
