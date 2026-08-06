import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runResearch, runRollingResearch } from './backend/src/research/engine.js';

const DATASET_VERSION = 'local-candles-20260805T1200Z-v1';
const DATA_CUTOFF = 1785934800000;
const db = new DatabaseSync('data/hyperarbitrary.db', { readOnly: true });
const rows = db.prepare(`SELECT symbol, timestamp, close_timestamp AS closeTimestamp, open, high, low, close, volume, estimated_notional_volume AS estimatedNotionalVolume FROM candles WHERE timestamp < ? ORDER BY timestamp ASC`).all(DATA_CUTOFF) as any[];
const bySym = new Map<string, any[]>();
for (const row of rows) { const bucket = bySym.get(row.symbol); if (bucket) bucket.push(row); else bySym.set(row.symbol, [row]); }
const series = [...bySym.entries()].map(([symbol, bars]) => ({ symbol, bars })).filter((item) => item.bars.length > 500);
const seed = 20260805;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor((values.length - 1) * p))]!;
const mb = (bytes: number) => Number((bytes / 1024 / 1024).toFixed(1));

async function benchmark(name: string, run: () => unknown, phases?: Record<string, number>): Promise<void> {
  const warmupStarted = performance.now();
  run();
  const warmupMs = performance.now() - warmupStarted;
  (globalThis as unknown as { gc?: () => void }).gc?.();
  const durations: number[] = []; const rss: number[] = []; const heap: number[] = []; let summary = '';
  for (let i = 0; i < 5; i += 1) {
    const start = performance.now();
    const result = run() as { pairs?: unknown[]; summary?: unknown; trades?: unknown[] };
    durations.push(performance.now() - start); rss.push(process.memoryUsage().rss); heap.push(process.memoryUsage().heapUsed);
    summary = hash({ pairs: result.pairs?.length ?? 0, trades: result.trades?.length ?? 0, summary: result.summary ?? null, seed });
    (globalThis as unknown as { gc?: () => void }).gc?.();
  }
  console.log(JSON.stringify({ name, warmupMs: Number(warmupMs.toFixed(1)), p50Ms: Number(percentile(durations, .5).toFixed(1)), p95Ms: Number(percentile(durations, .95).toFixed(1)), minMs: Number(Math.min(...durations).toFixed(1)), maxMs: Number(Math.max(...durations).toFixed(1)), rssPeakMb: mb(Math.max(...rss)), heapPeakMb: mb(Math.max(...heap)), phases: phases ?? {}, resultHash: summary }));
}

console.log(JSON.stringify({ datasetVersion: DATASET_VERSION, dataCutoff: new Date(DATA_CUTOFF).toISOString(), symbols: series.length, barsPerSymbol: series[0]?.bars.length ?? 0, seed, node: process.version, polars: '0.25.2', repeats: 5 }));
const phase720: Record<string, number> = {};
await benchmark('research-52x720-lag6', () => runResearch({ series, seed, dataCutoff: DATA_CUTOFF, datasetVersion: DATASET_VERSION, config: { lookbackBars: 720, maxLagBars: 6 }, profile: (stage, durationMs) => { phase720[stage] = durationMs; } }), phase720);
const phase2000: Record<string, number> = {};
await benchmark('research-52x2000-lag12', () => runResearch({ series, seed, dataCutoff: DATA_CUTOFF, datasetVersion: DATASET_VERSION, config: { lookbackBars: 2000, maxLagBars: 12 }, profile: (stage, durationMs) => { phase2000[stage] = durationMs; } }), phase2000);
const phaseRolling: Record<string, number> = {};
await benchmark('rolling-52x2000-lag6-fold3', () => runRollingResearch({ series, config: { lookbackBars: 2000, maxLagBars: 6 }, options: { folds: 3, seed, dataCutoff: DATA_CUTOFF, datasetVersion: DATASET_VERSION, profile: (stage, durationMs) => { phaseRolling[stage] = durationMs; } } }), phaseRolling);
db.close();
