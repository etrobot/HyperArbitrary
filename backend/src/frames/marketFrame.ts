import { buildWideMarketColumns } from './polarsAdapter.js';
import { FEATURE_ENGINE_VERSION, type MarketFrame, type MarketFrameInput } from './types.js';
export type { MarketFrame } from './types.js';
import { structuredLog } from '../util/structuredLog.js';
import { TREND_SHORT_BARS } from '../../../shared/constants.js';

function toColumn(values: Array<number | null>): { values: Float64Array; valid: Uint8Array; nullCount: number } {
  const output = new Float64Array(values.length);
  const valid = new Uint8Array(values.length);
  let nullCount = 0;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (typeof value === 'number' && Number.isFinite(value)) {
      output[i] = value;
      valid[i] = 1;
    } else nullCount += 1;
  }
  return { values: output, valid, nullCount };
}

function symbolMajor(columns: Map<string, Array<number | null>>, symbols: string[], width: number): { values: Float64Array; valid: Uint8Array; nullCount: number } {
  const values = new Float64Array(symbols.length * width);
  const valid = new Uint8Array(symbols.length * width);
  let nullCount = 0;
  for (let symbolIndex = 0; symbolIndex < symbols.length; symbolIndex += 1) {
    const column = columns.get(symbols[symbolIndex]!);
    for (let timeIndex = 0; timeIndex < width; timeIndex += 1) {
      const value = column?.[timeIndex];
      const offset = symbolIndex * width + timeIndex;
      if (typeof value === 'number' && Number.isFinite(value)) {
        values[offset] = value;
        valid[offset] = 1;
      } else nullCount += 1;
    }
  }
  return { values, valid, nullCount };
}

export function buildMarketFrame(input: MarketFrameInput): MarketFrame {
  const started = performance.now();
  const rollingWindow = Math.max(2, Math.trunc(input.rollingWindow ?? TREND_SHORT_BARS[1]));
  const wide = buildWideMarketColumns({ ...input, rollingWindow, dataCutoff: input.dataCutoff });
  const open = symbolMajor(wide.opens, wide.symbols, wide.timestamps.length);
  const close = symbolMajor(wide.closes, wide.symbols, wide.timestamps.length);
  const returns = symbolMajor(wide.returns, wide.symbols, wide.timestamps.length);
  const rollingMean = symbolMajor(wide.rollingMean, wide.symbols, wide.timestamps.length);
  const rollingStd = symbolMajor(wide.rollingStd, wide.symbols, wide.timestamps.length);
  const funding = symbolMajor(wide.funding, wide.symbols, wide.timestamps.length);
  const symbolIndex = new Map(wide.symbols.map((symbol, index) => [symbol, index]));
  const result = {
    symbols: wide.symbols,
    timestamps: wide.timestamps,
    symbolIndex,
    open: open.values,
    openValid: open.valid,
    close: close.values,
    closeValid: close.valid,
    returns: returns.values,
    returnValid: returns.valid,
    funding: funding.values,
    fundingValid: funding.valid,
    rollingMean: rollingMean.values,
    rollingStd: rollingStd.values,
    rollingValid: rollingMean.valid,
    rollingWindow,
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? null,
    featureEngineVersion: FEATURE_ENGINE_VERSION,
    metadata: {
      candleRows: wide.candleRowCount,
      fundingRows: wide.fundingRowCount,
      nullCloseCount: close.nullCount,
      nullReturnCount: returns.nullCount,
      durationMs: performance.now() - started,
    },
  };
  structuredLog({ level: 'info', module: 'marketFrame', stage: 'frame_build', operation: 'marketFrame', symbolCount: result.symbols.length, barCount: result.metadata.candleRows, nullCount: result.metadata.nullCloseCount + result.metadata.nullReturnCount, durationMs: Number(result.metadata.durationMs.toFixed(1)), datasetVersion: result.datasetVersion, dataCutoff: result.dataCutoff, featureEngineVersion: result.featureEngineVersion });
  return result;
}

export function frameOffset(frame: MarketFrame, symbol: string, timestampIndex: number): number {
  const symbolIndex = frame.symbolIndex.get(symbol);
  if (symbolIndex === undefined) throw new Error(`MarketFrame 缺少 symbol: ${symbol}`);
  return symbolIndex * frame.timestamps.length + timestampIndex;
}
