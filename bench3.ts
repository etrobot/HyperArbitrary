import { DatabaseSync } from 'node:sqlite';
import { runPortfolioBacktest } from './backend/src/backtest/portfolioEngine.js';
import { buildBacktestContext } from './backend/src/backtest/context.js';
import { clearBacktestContextCache } from './backend/src/backtest/contextCache.js';

const DATASET_VERSION = 'local-candles-20260805T1200Z-v1';
const DATA_CUTOFF = 1785934800000;
const db = new DatabaseSync('data/hyperarbitrary.db', { readOnly: true });
const rows = db.prepare(`SELECT symbol, timestamp, close_timestamp AS closeTimestamp, open, high, low, close, volume, estimated_notional_volume AS estimatedNotionalVolume FROM candles WHERE timestamp < ? ORDER BY timestamp ASC`).all(DATA_CUTOFF) as any[];
const bySym = new Map<string, any[]>();
for (const row of rows) { const bucket = bySym.get(row.symbol); if (bucket) bucket.push(row); else bySym.set(row.symbol, [row]); }
const series = [...bySym.entries()].map(([symbol, bars]) => ({ symbol, bars })).filter((item) => item.bars.length > 4000).map((item) => ({ symbol: item.symbol, bars: item.bars.slice(-3000) }));
const names = series.map((item) => item.symbol);
const pairs = Array.from({ length: 10 }, (_, i) => ({ pairId: `P${i}`, leader: names[i % names.length]!, follower: names[(i + 1) % names.length]!, lagBars: (i % 6) + 1, relationSign: (i % 2 ? 1 : -1) as 1 | -1, score: 50, synchronousCorrelation: 0, laggedCorrelation: 0, lagEdge: .05, directionalAccuracy: .55, shapeSimilarity: 0, trainLagEdge: .05, validationLagEdge: .05, validationDirectionalAccuracy: .55, pValue: .01, fdrQValue: .01, hypothesisCount: 1, permutationCount: 0, returnBasis: 'raw' as const, startTimestamp: 0, endTimestamp: 0 }));
const context = buildBacktestContext({ series, datasetVersion: DATASET_VERSION, dataCutoff: DATA_CUTOFF });
for (const mode of ['cold', 'shared'] as const) {
  if (mode === 'shared') runPortfolioBacktest({ pairs, series, context, datasetVersion: DATASET_VERSION, dataCutoff: DATA_CUTOFF, config: { trendFilter: 'off' } });
  const durations: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    if (mode === 'cold') clearBacktestContextCache();
    const start = performance.now();
    runPortfolioBacktest({ pairs, series, context: mode === 'shared' ? context : undefined, datasetVersion: DATASET_VERSION, dataCutoff: DATA_CUTOFF, config: { trendFilter: 'off' } });
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  console.log(JSON.stringify({ datasetVersion: DATASET_VERSION, dataCutoff: new Date(DATA_CUTOFF).toISOString(), mode, p50Ms: Number(durations[2]!.toFixed(1)), p95Ms: Number(durations[4]!.toFixed(1)), bars: 3000, pairs: 10 }));
}
db.close();
