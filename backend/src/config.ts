import { resolve } from 'node:path';

import {
  DEFAULT_MARKET_LIMIT,
  DEFAULT_PORT,
  DEFAULT_SNAPSHOT_TTL_MS,
  HYPERLIQUID_INFO_URL,
  MAX_SPREAD_BPS,
  MIN_DAY_NTL_VLM,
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
};
