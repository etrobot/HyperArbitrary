import type { ResearchSeries } from './engine.js';
import { buildMarketFrame, type MarketFrame } from '../frames/marketFrame.js';
import type { CandleBar } from '../../../shared/types.js';

export interface ResearchMatrix {
  frame: MarketFrame;
  symbols: string[];
  timestamps: number[];
  values: Float64Array;
  valid: Uint8Array;
  width: number;
}

export function buildResearchMatrix(series: ResearchSeries[], options?: { lookbackBars?: number; pairLocalLookback?: boolean; dataCutoff?: number; datasetVersion?: string | null; profile?: (stage: string, durationMs: number) => void }): ResearchMatrix {
  const candles: CandleBar[] = series.flatMap((item) => item.bars);
  // dataCutoff is the exclusive end of the observation window, matching the
  // repository/API [startTime, endTime) contract.
  const frameStarted = performance.now();
  const frame = buildMarketFrame({ candles, endTime: options?.dataCutoff, dataCutoff: options?.dataCutoff, datasetVersion: options?.datasetVersion, includeOpen: false });
  options?.profile?.('frameBuild', performance.now() - frameStarted);
  const validTimestamps: number[] = [];
  for (let index = 0; index < frame.timestamps.length; index += 1) {
    let anyValid = false;
    for (const symbol of frame.symbols) {
      const symbolIndex = frame.symbolIndex.get(symbol)!;
      if (frame.returnValid[symbolIndex * frame.timestamps.length + index] === 1) {
        anyValid = true;
        break;
      }
    }
    if (anyValid) validTimestamps.push(frame.timestamps[index]!);
  }
  // Pair axes apply their own lookback after leader/follower overlap is known.
  // Keeping the full cutoff-filtered timestamp context prevents an unrelated
  // symbol from changing another pair's selected tail.
  const selected = options?.pairLocalLookback
    ? validTimestamps
    : options?.lookbackBars
      ? validTimestamps.slice(-options.lookbackBars)
      : validTimestamps;
  const frameIndex = new Map(frame.timestamps.map((timestamp, index) => [timestamp, index]));
  const selectedIndexes = selected.map((timestamp) => frameIndex.get(timestamp)!);
  const values = new Float64Array(frame.symbols.length * selected.length);
  const valid = new Uint8Array(values.length);
  for (let s = 0; s < frame.symbols.length; s += 1) for (let t = 0; t < selectedIndexes.length; t += 1) {
    const source = s * frame.timestamps.length + selectedIndexes[t]!;
    const target = s * selected.length + t;
    values[target] = frame.returns[source]!;
    valid[target] = frame.returnValid[source]!;
  }
  return { frame, symbols: frame.symbols, timestamps: selected, values, valid, width: selected.length };
}

export function matrixRows(matrix: ResearchMatrix, leader: string, follower: string): Array<{ t: number; x: number; y: number }> {
  const li = matrix.symbols.indexOf(leader); const fi = matrix.symbols.indexOf(follower);
  if (li < 0 || fi < 0) return [];
  const rows: Array<{ t: number; x: number; y: number }> = [];
  for (let t = 0; t < matrix.width; t += 1) {
    const xOffset = li * matrix.width + t; const yOffset = fi * matrix.width + t;
    if (matrix.valid[xOffset] && matrix.valid[yOffset]) rows.push({ t: matrix.timestamps[t]!, x: matrix.values[xOffset]!, y: matrix.values[yOffset]! });
  }
  return rows;
}
