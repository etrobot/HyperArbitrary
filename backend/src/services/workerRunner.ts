import { Worker } from 'node:worker_threads';
import { structuredLog } from '../util/structuredLog.js';

interface WorkerResult<T> { ok: boolean; result?: T; error?: string }

function workerUrl(name: string): URL {
  // tsx runs source files during tests/dev; the production build contains JS.
  return import.meta.url.endsWith('.ts')
    ? new URL(`../workers/${name}.ts`, import.meta.url)
    : new URL(`../workers/${name}.js`, import.meta.url);
}

export function runInWorker<TMessage, TResult>(name: string, message: TMessage, options?: { signal?: AbortSignal; onProgress?: (progress: number, stage?: string) => void }): Promise<TResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    structuredLog({ level: 'info', module: 'workerRunner', stage: 'worker_start', operation: name });
    // Do not propagate parent eval flags (notably --input-type=module), which
    // are valid for the parent but rejected when the worker loads a file.
    const sourceWorker = import.meta.url.endsWith('.ts');
    const execArgv = sourceWorker
      ? ['--import', 'tsx']
      : process.execArgv.filter((arg, index, args) => arg !== '--input-type=module' && arg !== '--eval' && arg !== '-e' && args[index - 1] !== '--eval' && args[index - 1] !== '-e');
    const worker = new Worker(workerUrl(name), { execArgv });
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener('abort', onAbort);
      structuredLog({ level: 'info', module: 'workerRunner', stage: 'worker_finish', operation: name, durationMs: Number((performance.now() - started).toFixed(1)) });
      callback();
      void worker.terminate();
    };
    const onAbort = () => finish(() => reject(new Error(`${name} cancelled`)));
    worker.once('error', (error) => finish(() => reject(error)));
    worker.on('message', (message: WorkerResult<TResult> & { type?: string; progress?: number; stage?: string }) => {
      if (message.type === 'progress') {
        if (typeof message.progress === 'number' && Number.isFinite(message.progress)) {
          options?.onProgress?.(Math.min(1, Math.max(0, message.progress)), typeof message.stage === 'string' ? message.stage : undefined);
        }
        return;
      }
      finish(() => {
        if (message.ok && message.result !== undefined) resolve(message.result);
        else reject(new Error(message.error ?? `${name} failed`));
      });
    });
    if (options?.signal?.aborted) return onAbort();
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    worker.postMessage(message);
  });
}
