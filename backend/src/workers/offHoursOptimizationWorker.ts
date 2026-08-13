import { parentPort } from 'node:worker_threads';
import type { OffHoursConfig, OffHoursOptimizationAxis } from '../../../shared/types.js';
import type { OffHoursWindow } from '../offhours/calendar.js';
import type { OffHoursSymbolInput } from '../offhours/engine.js';

const { runOffHoursOptimization } = import.meta.url.endsWith('.ts')
  ? await import('tsx/esm/api').then(({ tsImport }) => tsImport('../offhours/optimizer.js', import.meta.url))
  : await import('../offhours/optimizer.js');

if (!parentPort) throw new Error('offHoursOptimizationWorker 必须在 Worker 中运行');

parentPort.on('message', (message: {
  symbols: OffHoursSymbolInput[];
  windows: OffHoursWindow[];
  tradingDates: string[];
  baseConfig: OffHoursConfig;
  axes: OffHoursOptimizationAxis[];
  folds: number;
  trials: number;
  costScenariosBps: number[];
  seed?: number;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  cancelBuffer: SharedArrayBuffer;
}) => {
  try {
    const cancelled = new Int32Array(message.cancelBuffer);
    const result = runOffHoursOptimization({
      ...message,
      shouldAbort: () => Atomics.load(cancelled, 0) === 1,
      progress: (progress: number, stage?: 'optimizing' | 'stress_testing') => parentPort!.postMessage({ type: 'progress', progress, stage }),
    });
    parentPort!.postMessage({ ok: true, result });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
