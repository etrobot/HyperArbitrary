import type { BacktestSeries } from './portfolioEngine.js';
import { BACKTEST_FEATURE_ENGINE_VERSION, buildBacktestContext, type BacktestContext } from './context.js';
import { structuredLog } from '../util/structuredLog.js';
import { TREND_CONFIG_VERSION } from '../../../shared/constants.js';

interface CacheEntry {
  key: string;
  context: BacktestContext;
}

// The WeakMap makes the common repeated-trial path free of duplicate Polars
// frames without keeping request-owned series alive forever.
let cache = new WeakMap<readonly BacktestSeries[], CacheEntry[]>();
const MAX_VARIANTS_PER_SERIES = 4;

function keyOf(input: { series: readonly BacktestSeries[]; datasetVersion?: string | null; dataCutoff?: number | null; featureConfigVersion?: string; window?: { start: number; end: number } }): string {
  const symbols = input.series.map((series) => series.symbol).sort().join(',');
  const window = input.window ? `${input.window.start}:${input.window.end}` : 'none';
  const featureConfig = `${TREND_CONFIG_VERSION}\u0000${input.featureConfigVersion ?? 'default'}`;
  return `${BACKTEST_FEATURE_ENGINE_VERSION}\u0000${featureConfig}\u0000${symbols}\u0000${input.datasetVersion ?? 'none'}\u0000${input.dataCutoff ?? 'none'}\u0000${window}`;
}

export function getBacktestContext(input: {
  series: BacktestSeries[];
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  /** Context features are frozen by this version; trading parameters stay in the state machine. */
  featureConfigVersion?: string;
  window?: { start: number; end: number };
}): BacktestContext {
  const key = keyOf(input);
  const entries = cache.get(input.series) ?? [];
  const hit = entries.find((entry) => entry.key === key);
  if (hit) {
    structuredLog({ level: 'debug', module: 'contextCache', stage: 'cache_hit', operation: 'backtestContext', datasetVersion: input.datasetVersion ?? null, dataCutoff: input.dataCutoff ?? null, featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION, cacheHit: true });
    return hit.context;
  }
  const context = buildBacktestContext(input);
  entries.push({ key, context });
  while (entries.length > MAX_VARIANTS_PER_SERIES) entries.shift();
  cache.set(input.series, entries);
  structuredLog({ level: 'debug', module: 'contextCache', stage: 'cache_miss', operation: 'backtestContext', datasetVersion: input.datasetVersion ?? null, dataCutoff: input.dataCutoff ?? null, featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION, cacheHit: false });
  return context;
}

export function clearBacktestContextCache(): void {
  cache = new WeakMap<readonly BacktestSeries[], CacheEntry[]>();
}
