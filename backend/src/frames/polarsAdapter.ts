import pl from 'nodejs-polars';
import { BAR_MS, TREND_SHORT_BARS } from '../../../shared/constants.js';
import type { CandleBar, FundingBar } from '../../../shared/types.js';

export interface WideMarketColumns {
  symbols: string[];
  timestamps: number[];
  opens: Map<string, Array<number | null>>;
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
  intervalMs?: number;
  dataCutoff?: number | null;
  includeRolling?: boolean;
  includeOpen?: boolean;
  rollingWindow?: number;
}): WideMarketColumns {
  const start = input.startTime ?? Number.NEGATIVE_INFINITY;
  const end = input.endTime ?? Number.POSITIVE_INFINITY;
  const closeEnd = input.dataCutoff ?? input.endTime ?? Number.POSITIVE_INFINITY;
  const intervalMs = input.intervalMs ?? BAR_MS;
  const candleSymbols: string[] = []; const candleTimestamps: number[] = []; const candleOpens: number[] = []; const candleCloses: number[] = [];
  const candleKeys = new Set<string>();
  for (const row of input.candles) {
    // The close timestamp is treated as an exclusive observation boundary:
    // an exact-boundary bar may still be in formation in the upstream feed.
    if (row.timestamp < start || row.timestamp >= end || row.closeTimestamp >= closeEnd) continue;
    const key = `${row.symbol}\u0000${row.timestamp}`;
    if (candleKeys.has(key)) throw new Error(`candles 存在重复时间点: ${row.symbol}@${row.timestamp}`);
    candleKeys.add(key);
    candleSymbols.push(row.symbol); candleTimestamps.push(row.timestamp); candleOpens.push(row.open); candleCloses.push(row.close);
  }
  const funding: Array<{ symbol: string; timestamp: number; funding: number }> = [];
  for (const row of input.funding ?? []) {
    if (row.timestamp < start || row.timestamp >= end || row.timestamp >= closeEnd) continue;
    funding.push({ symbol: row.symbol, timestamp: row.timestamp, funding: row.fundingRate });
  }
  assertNoDuplicate(funding, 'funding');

  if (!candleSymbols.length) return { symbols: [], timestamps: [], opens: new Map(), closes: new Map(), returns: new Map(), rollingMean: new Map(), rollingStd: new Map(), funding: new Map(), candleRowCount: 0, fundingRowCount: funding.length };

  const long = pl.DataFrame({
    symbol: candleSymbols,
    timestamp: candleTimestamps,
    open: candleOpens,
    close: candleCloses,
  });
  // One native sort + multi-value pivot produces both execution opens and
  // mark closes. This avoids building a second independent wide frame for the
  // backtest while retaining a single deterministic market timeline.
  const sorted = long.lazy().sort(['timestamp', 'symbol']).collectSync();
  const opens = new Map<string, Array<number | null>>();
  const closes = new Map<string, Array<number | null>>();
  let symbols: string[];
  let timestamps: number[];
  if (input.includeOpen === false) {
    const wide = sorted.pivot('close', { index: 'timestamp', on: 'symbol', sortColumns: true }).sort('timestamp');
    symbols = wide.columns.filter((name: string) => name !== 'timestamp').sort();
    timestamps = columnValues(wide, 'timestamp').map((value) => Number(value));
    for (const symbol of symbols) closes.set(symbol, columnValues(wide, symbol));
  } else {
    const separator = '\u0001';
    const wide = sorted.pivot(['open', 'close'], { index: 'timestamp', on: 'symbol', sortColumns: true, separator }).sort('timestamp');
    const closePrefix = `close${separator}`;
    const openPrefix = `open${separator}`;
    symbols = wide.columns.filter((name: string) => name.startsWith(closePrefix)).map((name: string) => name.slice(closePrefix.length)).sort();
    timestamps = columnValues(wide, 'timestamp').map((value) => Number(value));
    for (const symbol of symbols) {
      opens.set(symbol, columnValues(wide, `${openPrefix}${symbol}`));
      closes.set(symbol, columnValues(wide, `${closePrefix}${symbol}`));
    }
  }

  const returns = new Map<string, Array<number | null>>();
  const candlesBySymbol = new Map<string, Array<{ timestamp: number; close: number }>>();
  for (let i = 0; i < candleSymbols.length; i += 1) {
    const symbol = candleSymbols[i]!;
    const rows = candlesBySymbol.get(symbol);
    const row = { timestamp: candleTimestamps[i]!, close: candleCloses[i]! };
    if (rows) rows.push(row);
    else candlesBySymbol.set(symbol, [row]);
  }
  const timestampIndex = new Map(timestamps.map((timestamp, index) => [timestamp, index]));
  for (const symbol of symbols) {
    const aligned = Array.from({ length: timestamps.length }, () => null as number | null);
    const rows = [...(candlesBySymbol.get(symbol) ?? [])].sort((a, b) => a.timestamp - b.timestamp);
    for (let i = 1; i < rows.length; i += 1) {
      const previous = rows[i - 1]!;
      const current = rows[i]!;
      // A symbol's return may not cross its own missing bar. Other symbols'
      // timestamps are irrelevant to this calculation.
      if (current.timestamp - previous.timestamp !== intervalMs) continue;
      if (!(previous.close > 0) || !(current.close > 0) || !Number.isFinite(previous.close) || !Number.isFinite(current.close)) continue;
      const index = timestampIndex.get(current.timestamp);
      if (index !== undefined) aligned[index] = Math.log(current.close / previous.close);
    }
    returns.set(symbol, aligned);
  }
  // Rolling features use the same per-symbol return columns. Nulls from the
  // pivot and symbol-local gaps remain null instead of becoming zero returns.
  const returnFrame = pl.DataFrame({
    timestamp: timestamps,
    ...Object.fromEntries(symbols.map((symbol) => [symbol, returns.get(symbol)!])),
  });
  const rollingMean = new Map<string, Array<number | null>>();
  const rollingStd = new Map<string, Array<number | null>>();
  if (input.includeRolling !== false) {
    const rollingWindow = Math.max(2, Math.trunc(input.rollingWindow ?? TREND_SHORT_BARS[1]));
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
  if (funding.length) {
    const fundingFrame = pl.DataFrame({
      symbol: funding.map((row) => row.symbol),
      timestamp: funding.map((row) => row.timestamp),
      funding: funding.map((row) => row.funding),
    });
    const fundingPivot = fundingFrame.pivot('funding', { index: 'timestamp', on: 'symbol' }).sort('timestamp');
    const fundingTimestamps = columnValues(fundingPivot, 'timestamp').map((value) => Number(value));
    const fundingIndex = new Map(fundingTimestamps.map((timestamp, index) => [timestamp, index]));
    for (const symbol of symbols) {
      if (!fundingPivot.columns.includes(symbol)) continue;
      const source = columnValues(fundingPivot, symbol);
      const target = fundingBySymbol.get(symbol)!;
      for (let i = 0; i < timestamps.length; i += 1) {
        const sourceIndex = fundingIndex.get(timestamps[i]!);
        if (sourceIndex !== undefined) target[i] = source[sourceIndex] ?? null;
      }
    }
  }
  return { symbols, timestamps, opens, closes, returns, rollingMean, rollingStd, funding: fundingBySymbol, candleRowCount: candleSymbols.length, fundingRowCount: funding.length };
}
