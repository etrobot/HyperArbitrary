import { parentPort } from 'node:worker_threads';
import type { DailyPairSelectionSnapshot, PortfolioBacktestConfig, WalkForwardBacktestResult } from '../../../shared/types.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';

const { runDynamicPortfolioBacktest } = import.meta.url.endsWith('.ts')
  ? await import('tsx/esm/api').then(({ tsImport }) => tsImport('../backtest/dynamicPortfolioEngine.js', import.meta.url))
  : await import('../backtest/dynamicPortfolioEngine.js');

if (!parentPort) throw new Error('dynamicBacktestWorker 必须在 Worker 中运行');
parentPort.on('message', (message: {
  schedule: DailyPairSelectionSnapshot[];
  series: BacktestSeries[];
  config: Partial<PortfolioBacktestConfig>;
  startTime: number;
  endTime: number;
  datasetVersion: string | null;
  dataCutoff: number;
  strategyVersion?: string;
}) => {
  try {
    const result = runDynamicPortfolioBacktest({
      ...message,
      progress: (progress: number) => parentPort!.postMessage({ type: 'progress', progress }),
    });
    parentPort!.postMessage({ ok: true, result: result as WalkForwardBacktestResult });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
