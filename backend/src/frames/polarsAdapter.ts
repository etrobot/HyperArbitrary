import pl from 'nodejs-polars';
import type { CandleBar, FundingBar } from '../../../shared/types.js';

export interface WideMarketColumns {
  symbols: string[];
  timestamps: number[];
  closes: Map<string, Array<number | null>>;
  returns: Map<string, Array<number | null>>;
  rollingMean: Map<string, Array<number | null>>;
  rollingStd: Map<string, Array<number | null>>;
  funding: Map<string, Array<number | null>>;
  candleRowCount: number;
  fundingRowCount: number;
}

function assertNoDuplicate<T extends { symbol: string; timestamp: number }>(rows: T[], label: string): void {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = `${row.symbol}\u0000${row.timestamp}`;
    if (seen.has(key)) throw new Error(`${label} 存在重复时间点: ${row.symbol}@${row.timestamp}`);
    seen.add(key);
  }
}

function columnValues(frame: any, name: string): Array<number | null> {
  return frame.getColumn(name).toArray() as Array<number | null>;
}

/**
 * The only nodejs-polars API surface used by the production frame builder.
 * Keeping pivot/sort/return expressions here makes the installed Polars
 * version a contract-testable adapter instead of leaking overloads elsewhere.
 */
export function buildWideMarketColumns(input: {
  candles: CandleBar[];
  funding?: FundingBar[];
  startTime?: number;
  endTime?: number;
  dataCutoff?: number | null;
  includeRolling?: boolean;
  rollingWindow?: number;
}): WideMarketColumns {
  const start = input.startTime ?? Number.NEGATIVE_INFINITY;
  const end = input.endTime ?? Number.POSITIVE_INFINITY;
  const closeEnd = input.dataCutoff ?? input.endTime ?? Number.POSITIVE_INFINITY;
  const candleSymbols: string[] = []; const candleTimestamps: number[] = []; const candleCloses: number[] = [];
  const candleKeys = new Set<string>();
  for (const row of input.candles) {
    // Both the query window and dataCutoff are half-open boundaries. A bar
    // whose close lands exactly on the boundary is not part of the observed
    // dataset yet.
    if (row.timestamp < start || row.timestamp >= end || row.closeTimestamp >= closeEnd) continue;
    const key = `${row.symbol}\u0000${row.timestamp}`;
    if (candleKeys.has(key)) throw new Error(`candles 存在重复时间点: ${row.symbol}@${row.timestamp}`);
    candleKeys.add(key);
    candleSymbols.push(row.symbol); candleTimestamps.push(row.timestamp); candleCloses.push(row.close);
  }
  const funding: Array<{ symbol: string; timestamp: number; funding: number }> = [];
  for (const row of input.funding ?? []) {
    if (row.timestamp < start || row.timestamp >= end || row.timestamp >= closeEnd) continue;
    funding.push({ symbol: row.symbol, timestamp: row.timestamp, funding: row.fundingRate });
  }
  assertNoDuplicate(funding, 'funding');

  if (!candleSymbols.length) return { symbols: [], timestamps: [], closes: new Map(), returns: new Map(), rollingMean: new Map(), rollingStd: new Map(), funding: new Map(), candleRowCount: 0, fundingRowCount: funding.length };

  const long = pl.DataFrame({
    symbol: candleSymbols,
    timestamp: candleTimestamps,
    close: candleCloses,
  });
  const sorted = long.lazy().sort(['timestamp', 'symbol']).collectSync();
  const wide = sorted.pivot('close', { index: 'timestamp', on: 'symbol' }).sort('timestamp');
  const symbols = wide.columns.filter((name: string) => name !== 'timestamp').sort();
  const timestamps = columnValues(wide, 'timestamp').map((value) => Number(value));
  const closes = new Map<string, Array<number | null>>();
  for (const symbol of symbols) closes.set(symbol, columnValues(wide, symbol));

  // Polars performs the vectorized log/shift calculation. Nulls from pivot
  // and the first shifted row are intentionally retained.
  const returnFrame = wide.select(
    'timestamp',
    ...symbols.map((symbol) => pl.col(symbol).log().sub(pl.col(symbol).log().shift(1)).alias(symbol)),
  );
  const returns = new Map<string, Array<number | null>>();
  for (const symbol of symbols) returns.set(symbol, columnValues(returnFrame, symbol));
  const rollingMean = new Map<string, Array<number | null>>();
  const rollingStd = new Map<string, Array<number | null>>();
  if (input.includeRolling !== false) {
    const rollingWindow = Math.max(2, Math.trunc(input.rollingWindow ?? 72));
    const rollingMeanFrame = returnFrame.select(
      'timestamp',
      ...symbols.map((symbol) => pl.col(symbol).rollingMean({ windowSize: rollingWindow, minPeriods: rollingWindow }).alias(symbol)),
    );
    const rollingStdFrame = returnFrame.select(
      'timestamp',
      ...symbols.map((symbol) => pl.col(symbol).rollingStd({ windowSize: rollingWindow, minPeriods: rollingWindow, ddof: 0 }).alias(symbol)),
    );
    for (const symbol of symbols) { rollingMean.set(symbol, columnValues(rollingMeanFrame, symbol)); rollingStd.set(symbol, columnValues(rollingStdFrame, symbol)); }
  }

  const fundingBySymbol = new Map<string, Array<number | null>>();
  for (const symbol of symbols) fundingBySymbol.set(symbol, Array.from({ length: timestamps.length }, () => null));
  const timestampToIndex = new Map(timestamps.map((timestamp, index) => [timestamp, index]));
  for (const row of funding) {
    const values = fundingBySymbol.get(row.symbol);
    if (!values) continue;
    const index = timestampToIndex.get(row.timestamp) ?? -1;
    if (index >= 0) values[index] = row.funding;
  }
  return { symbols, timestamps, closes, returns, rollingMean, rollingStd, funding: fundingBySymbol, candleRowCount: candleSymbols.length, fundingRowCount: funding.length };
}
