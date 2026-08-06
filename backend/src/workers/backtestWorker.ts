import { parentPort } from 'node:worker_threads';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import type { PairResearchResult, PortfolioBacktestConfig } from '../../../shared/types.js';

const { runPortfolioBacktest } = import.meta.url.endsWith('.ts')
  ? await import('tsx/esm/api').then(({ tsImport }) => tsImport('../backtest/portfolioEngine.js', import.meta.url))
  : await import('../backtest/portfolioEngine.js');

if (!parentPort) throw new Error('backtestWorker 必须在 Worker 中运行');
parentPort.on('message', (message: { pairs: PairResearchResult[]; series: BacktestSeries[]; config: Partial<PortfolioBacktestConfig>; datasetVersion: string | null; dataCutoff: number; strategyVersion?: string }) => {
  try {
    const result = runPortfolioBacktest({ ...message, progress: (progress: number) => parentPort!.postMessage({ type: 'progress', progress }) });
    parentPort!.postMessage({ ok: true, result });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
