import { parentPort } from 'node:worker_threads';
import type { ResearchConfig, RollingResearchResult } from '../../../shared/types.js';
import type { ResearchSeries, RollingResearchOptions } from '../research/engine.js';

const { runRollingResearch } = import.meta.url.endsWith('.ts')
  ? await import('tsx/esm/api').then(({ tsImport }) => tsImport('../research/engine.js', import.meta.url))
  : await import('../research/engine.js');

if (!parentPort) throw new Error('researchWorker 必须在 Worker 中运行');
parentPort.on('message', (message: { series: ResearchSeries[]; config: Partial<ResearchConfig>; options: RollingResearchOptions }) => {
  try {
    const result = runRollingResearch({ ...message, options: { ...message.options, progress: (progress: number) => parentPort!.postMessage({ type: 'progress', progress }) } });
    parentPort!.postMessage({ ok: true, result: result as RollingResearchResult });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
