import { resolve } from 'node:path';

import {
  COST_FLOOR_MULTIPLE,
  DEFAULT_MAINTENANCE_MARGIN_RATIO,
  DEFAULT_MARKET_LIMIT,
  DEFAULT_MAX_SYMBOL_EXPOSURE_PCT,
  DEFAULT_PAPER_INITIAL_CAPITAL,
  DEFAULT_PORT,
  DEFAULT_RESEARCH_TTL_MS,
  DEFAULT_SNAPSHOT_TTL_MS,
  HYPERLIQUID_INFO_URL,
  HYPERLIQUID_MARKET_ARCHIVE_URL,
  MAX_SPREAD_BPS,
  MIN_DAY_NTL_VLM,
  PAPER_EVALUATION_INTERVAL_MS,
} from '../../shared/constants.js';

function positiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const config = {
  host: process.env.HOST ?? '127.0.0.1',
  port: positiveInteger(process.env.PORT, DEFAULT_PORT),
  databasePath: resolve(process.env.DATABASE_PATH ?? 'data/hyperarbitrary.db'),
  hyperliquidInfoUrl: process.env.HYPERLIQUID_INFO_URL ?? HYPERLIQUID_INFO_URL,
  hyperliquidMarketArchiveUrl: process.env.HYPERLIQUID_MARKET_ARCHIVE_URL ?? HYPERLIQUID_MARKET_ARCHIVE_URL,
  hyperliquidMarketArchivePath: resolve(process.env.HYPERLIQUID_MARKET_ARCHIVE_PATH ?? 'data/hyperliquid_download-data.7z'),
  hyperliquidMarketArchiveExtractPath: resolve(process.env.HYPERLIQUID_MARKET_ARCHIVE_EXTRACT_PATH ?? 'data/hyperliquid-market-archive'),
  marketSnapshotTtlMs: positiveInteger(
    process.env.MARKET_SNAPSHOT_TTL_MS,
    DEFAULT_SNAPSHOT_TTL_MS,
  ),
  ranking: {
    limit: positiveInteger(process.env.MARKET_LIMIT, DEFAULT_MARKET_LIMIT),
    minDayNtlVlm: positiveNumber(process.env.MIN_DAY_NTL_VLM, MIN_DAY_NTL_VLM),
    maxSpreadBps: positiveNumber(process.env.MAX_SPREAD_BPS, MAX_SPREAD_BPS),
    allowOnlyIsolated: process.env.ALLOW_ONLY_ISOLATED === 'true',
  },
  paper: {
    // 调度器默认开启，但没有 paper 账户时它完全空转：只有显式调用
    // POST /api/paper/account 之后才会产生订单。
    enabled: process.env.PAPER_TRADING_ENABLED !== 'false',
    intervalMs: positiveInteger(
      process.env.PAPER_EVALUATION_INTERVAL_MS,
      PAPER_EVALUATION_INTERVAL_MS,
    ),
    initialCapital: positiveNumber(
      process.env.PAPER_INITIAL_CAPITAL,
      DEFAULT_PAPER_INITIAL_CAPITAL,
    ),
    maintenanceMarginRatio: positiveNumber(
      process.env.PAPER_MAINTENANCE_MARGIN_RATIO,
      DEFAULT_MAINTENANCE_MARGIN_RATIO,
    ),
    maxSymbolExposurePct: positiveNumber(
      process.env.PAPER_MAX_SYMBOL_EXPOSURE_PCT,
      DEFAULT_MAX_SYMBOL_EXPOSURE_PCT,
    ),
    costFloorMultiple: positiveNumber(
      process.env.PAPER_COST_FLOOR_MULTIPLE,
      COST_FLOOR_MULTIPLE,
    ),
    researchTtlMs: positiveInteger(
      process.env.PAPER_RESEARCH_TTL_MS,
      DEFAULT_RESEARCH_TTL_MS,
    ),
  },
};
