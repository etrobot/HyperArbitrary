import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runPortfolioBacktest } from './backend/src/backtest/portfolioEngine.js';
import { buildBacktestContext } from './backend/src/backtest/context.js';

const DATASET_VERSION = 'local-candles-20260805T1200Z-v1';
const DATA_CUTOFF = 1785934800000;
const db = new DatabaseSync('data/hyperarbitrary.db', { readOnly: true });
const rows = db.prepare(`SELECT symbol, timestamp, close_timestamp AS closeTimestamp, open, high, low, close, volume, estimated_notional_volume AS estimatedNotionalVolume FROM candles WHERE timestamp < ? ORDER BY timestamp ASC`).all(DATA_CUTOFF) as any[];
const bySym = new Map<string, any[]>();
for (const row of rows) { const bucket = bySym.get(row.symbol); if (bucket) bucket.push(row); else bySym.set(row.symbol, [row]); }
const all = [...bySym.entries()].map(([symbol, bars]) => ({ symbol, bars })).filter((item) => item.bars.length > 4000);
const names = all.map((item) => item.symbol);
const pairs = (count: number) => Array.from({ length: count }, (_, i) => ({
  pairId: `P${i}`, leader: names[i % names.length]!, follower: names[(i + 1) % names.length]!, lagBars: (i % 6) + 1,
  relationSign: (i % 2 ? 1 : -1) as 1 | -1, score: 50, synchronousCorrelation: 0, laggedCorrelation: 0, lagEdge: .05,
  directionalAccuracy: .55, shapeSimilarity: 0, trainLagEdge: .05, validationLagEdge: .05, validationDirectionalAccuracy: .55,
  pValue: .01, fdrQValue: .01, hypothesisCount: 1, permutationCount: 0, returnBasis: 'raw' as const, startTimestamp: 0, endTimestamp: 0,
}));
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)]!;
for (const [pairCount, barCount] of [[5, 1000], [10, 1000], [10, 3000], [20, 5000]] as const) {
  const series = all.map((item) => ({ symbol: item.symbol, bars: item.bars.slice(-barCount) }));
  const contextStarted = performance.now();
  const context = buildBacktestContext({ series, datasetVersion: DATASET_VERSION, dataCutoff: DATA_CUTOFF });
  const contextBuildMs = performance.now() - contextStarted;
  const input = { pairs: pairs(pairCount), series, context, datasetVersion: DATASET_VERSION, dataCutoff: DATA_CUTOFF, config: { trendFilter: 'off' as const } };
  const warmupStarted = performance.now();
  runPortfolioBacktest(input);
  const warmupMs = performance.now() - warmupStarted;
  (globalThis as unknown as { gc?: () => void }).gc?.();
  const durations: number[] = []; const hashes: string[] = []; const rss: number[] = []; const heap: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const start = performance.now(); const result = runPortfolioBacktest(input); durations.push(performance.now() - start); rss.push(process.memoryUsage().rss / 1024 / 1024);
    heap.push(process.memoryUsage().heapUsed / 1024 / 1024);
    hashes.push(createHash('sha256').update(JSON.stringify({ trades: result.trades.length, final: result.metrics.finalCapital, skips: result.skipReasons })).digest('hex').slice(0, 12));
  }
  console.log(JSON.stringify({ datasetVersion: DATASET_VERSION, dataCutoff: new Date(DATA_CUTOFF).toISOString(), pairCount, barCount, contextBuildMs: Number(contextBuildMs.toFixed(1)), warmupMs: Number(warmupMs.toFixed(1)), p50Ms: Number(percentile(durations, .5).toFixed(1)), p95Ms: Number(percentile(durations, .95).toFixed(1)), rssPeakMb: Number(Math.max(...rss).toFixed(1)), heapPeakMb: Number(Math.max(...heap).toFixed(1)), trades: runPortfolioBacktest(input).trades.length, resultHash: hashes.at(-1) }));
}
const stabilitySeries = all.map((item) => ({ symbol: item.symbol, bars: item.bars.slice(-3000) }));
const stabilityContext = buildBacktestContext({ series: stabilitySeries, datasetVersion: DATASET_VERSION, dataCutoff: DATA_CUTOFF });
const stabilityPairs = pairs(10);
const stabilityInput = { pairs: stabilityPairs, series: stabilitySeries, context: stabilityContext, datasetVersion: DATASET_VERSION, dataCutoff: DATA_CUTOFF, config: { trendFilter: 'off' as const } };
const stabilityRss: number[] = [];
for (let i = 0; i < 20; i += 1) {
  runPortfolioBacktest(stabilityInput);
  (globalThis as unknown as { gc?: () => void }).gc?.();
  stabilityRss.push(process.memoryUsage().rss / 1024 / 1024);
}
const monotonic = stabilityRss.every((value, index) => index === 0 || value <= stabilityRss[index - 1]! + 8);
console.log(JSON.stringify({ datasetVersion: DATASET_VERSION, dataCutoff: new Date(DATA_CUTOFF).toISOString(), repeatedRuns: 20, rssStartMb: Number(stabilityRss[0]!.toFixed(1)), rssEndMb: Number(stabilityRss.at(-1)!.toFixed(1)), rssPeakMb: Number(Math.max(...stabilityRss).toFixed(1)), rssMinMb: Number(Math.min(...stabilityRss).toFixed(1)), monotonicGrowth: !monotonic }));
db.close();
