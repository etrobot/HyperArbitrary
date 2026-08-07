import type { CandleBar, FundingBar } from '../../../shared/types.js';

export interface MarketFrameInput {
  candles: CandleBar[];
  funding?: FundingBar[];
  startTime?: number;
  endTime?: number;
  intervalMs?: number;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  rollingWindow?: number;
  includeRolling?: boolean;
  includeOpen?: boolean;
}

/**
 * Columnar, read-only market data used by research and backtest adapters.
 *
 * `returns` and `valid` use symbol-major layout:
 *   symbolIndex * timestamps.length + timestampIndex
 *
 * Prices deliberately remain nullable at the public boundary.  Consumers
 * must use `valid` instead of interpreting a missing price as zero.
 */
export interface MarketFrame {
  readonly symbols: string[];
  readonly timestamps: number[];
  readonly symbolIndex: ReadonlyMap<string, number>;
  readonly open: Float64Array;
  readonly openValid: Uint8Array;
  readonly close: Float64Array;
  readonly closeValid: Uint8Array;
  readonly returns: Float64Array;
  readonly returnValid: Uint8Array;
  readonly funding: Float64Array;
  readonly fundingValid: Uint8Array;
  readonly rollingMean: Float64Array;
  readonly rollingStd: Float64Array;
  readonly rollingValid: Uint8Array;
  readonly rollingWindow: number;
  readonly datasetVersion: string | null;
  readonly dataCutoff: number | null;
  readonly featureEngineVersion: string;
  readonly metadata: {
    candleRows: number;
    fundingRows: number;
    nullCloseCount: number;
    nullReturnCount: number;
    durationMs: number;
  };
}

export const FEATURE_ENGINE_VERSION = 'market-frame-polars-v4-15m-open-return-funding';
