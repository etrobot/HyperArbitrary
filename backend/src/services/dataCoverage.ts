import { createHash } from 'node:crypto';
import {
  DATASET_VERSION_ALGO,
  HISTORY_END_DRIFT_MS,
  HOUR_MS,
} from '../../../shared/constants.js';
import type { CandleBar, DataCoverage, DataGap, SymbolCoverage } from '../../../shared/types.js';

export interface CoverageRow {
  symbol: string;
  timestamp: number;
}

export interface CandleReadinessSymbol {
  symbol: string;
  barCount: number;
  latestTimestamp: number | null;
  enoughBars: boolean;
  fresh: boolean;
  missingBars: number;
  staleByMs: number | null;
}

export interface CandleReadiness {
  ready: boolean;
  requiredBars: number;
  freshnessMs: number;
  endTime: number;
  symbols: CandleReadinessSymbol[];
}

/**
 * 运行前的最小行情门槛：只统计已收盘、位于请求窗口内的有效 candle。
 * 数量和新鲜度分开报告，调用方可以在回补后明确决定继续、筛掉标的或返回 422。
 */
export function inspectCandleReadiness(input: {
  bars: CandleBar[];
  symbols: string[];
  requiredBars: number;
  endTime: number;
  freshnessMs?: number;
}): CandleReadiness {
  const freshnessMs = input.freshnessMs ?? HISTORY_END_DRIFT_MS;
  const requiredBars = Math.max(1, Math.trunc(input.requiredBars));
  const bySymbol = new Map<string, CandleBar[]>();
  for (const bar of input.bars) {
    if (bar.timestamp >= input.endTime || bar.closeTimestamp >= input.endTime) continue;
    const rows = bySymbol.get(bar.symbol);
    if (rows) rows.push(bar);
    else bySymbol.set(bar.symbol, [bar]);
  }
  const symbols = input.symbols.map((symbol) => {
    const rows = bySymbol.get(symbol) ?? [];
    const latestTimestamp = rows.reduce<number | null>((latest, bar) => Math.max(latest ?? 0, bar.timestamp), null);
    const barCount = rows.length;
    const enoughBars = barCount >= requiredBars;
    const fresh = latestTimestamp !== null && latestTimestamp >= input.endTime - freshnessMs;
    return {
      symbol,
      barCount,
      latestTimestamp,
      enoughBars,
      fresh,
      missingBars: Math.max(0, requiredBars - barCount),
      staleByMs: latestTimestamp === null ? null : Math.max(0, input.endTime - freshnessMs - latestTimestamp),
    };
  });
  return { ready: symbols.every((item) => item.enoughBars && item.fresh), requiredBars, freshnessMs, endTime: input.endTime, symbols };
}

/**
 * 数据集覆盖统计与 dataset version。
 *
 * 增量判断不能只靠 MIN/MAX（中间缺 bar 会被误判为已覆盖），而必须按 1h 自然
 * 网格检查每个预期小时点是否出现（§3.2 缺口 2）。缺口只统计已完整收盘的小时
 * （t + 1h <= endTime - drift），避免把「正在形成」的最后一根 bar 当成缺口。
 */
export function computeCoverage(input: {
  rows: CoverageRow[];
  symbols: string[];
  requestedStart: number;
  requestedEnd: number;
  generatedAt?: string;
}): DataCoverage {
  const bySymbol = new Map<string, Set<number>>();
  for (const row of input.rows) {
    let set = bySymbol.get(row.symbol);
    if (!set) { set = new Set(); bySymbol.set(row.symbol, set); }
    set.add(row.timestamp);
  }
  const effectiveEnd = input.requestedEnd - HISTORY_END_DRIFT_MS;
  const startAligned = Math.ceil(input.requestedStart / HOUR_MS) * HOUR_MS;
  const grid: number[] = [];
  for (let t = startAligned; t + HOUR_MS <= effectiveEnd; t += HOUR_MS) grid.push(t);

  const symbols: SymbolCoverage[] = [];
  let totalExpected = 0;
  let totalPresent = 0;
  for (const symbol of input.symbols) {
    const present = bySymbol.get(symbol) ?? new Set<number>();
    const expectedBars = grid.length;
    let presentBars = 0;
    const gaps: DataGap[] = [];
    let gapStart: number | null = null;
    for (let i = 0; i < grid.length; i += 1) {
      const t = grid[i]!;
      if (present.has(t)) {
        presentBars += 1;
        if (gapStart !== null) {
          const span = i - gapStart;
          gaps.push({ start: grid[gapStart]!, end: grid[i - 1]! + HOUR_MS, missingBars: span });
          gapStart = null;
        }
      } else if (gapStart === null) {
        gapStart = i;
      }
    }
    if (gapStart !== null && grid.length > gapStart) {
      gaps.push({ start: grid[gapStart]!, end: grid[grid.length - 1]! + HOUR_MS, missingBars: grid.length - gapStart });
    }
    totalExpected += expectedBars;
    totalPresent += presentBars;
    const timestamps = [...present].sort((a, b) => a - b);
    symbols.push({
      symbol,
      expectedBars,
      presentBars,
      coverageRatio: expectedBars > 0 ? presentBars / expectedBars : 0,
      gapCount: gaps.length,
      gaps: gaps.slice(0, 20),
      latestTimestamp: timestamps.at(-1) ?? null,
      earliestTimestamp: timestamps[0] ?? null,
    });
  }

  const overallCoverageRatio = totalExpected > 0 ? totalPresent / totalExpected : 0;
  const complete = input.symbols.every((symbol) => {
    const row = symbols.find((s) => s.symbol === symbol);
    return row !== undefined && row.expectedBars > 0 && row.gapCount === 0;
  });
  const datasetVersion = complete ? computeDatasetVersion(symbols, input.requestedEnd) : null;

  return {
    algorithm: DATASET_VERSION_ALGO,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    dataCutoff: symbols.reduce((latest, row) => Math.max(latest, row.latestTimestamp ?? 0), 0) || null,
    requestedStart: input.requestedStart,
    requestedEnd: input.requestedEnd,
    symbols,
    overallCoverageRatio,
    complete,
    datasetVersion,
  };
}

/** 对排序后的内容做 sha256：重复数据得到相同版本，任何数据变化都会变化。 */
export function computeDatasetVersion(
  symbols: SymbolCoverage[],
  requestedEnd: number,
): string {
  const hash = createHash('sha256');
  hash.update(String(requestedEnd));
  const ordered = [...symbols].sort((a, b) => a.symbol.localeCompare(b.symbol));
  for (const row of ordered) {
    hash.update([row.symbol, row.expectedBars, row.presentBars, row.earliestTimestamp ?? 0, row.latestTimestamp ?? 0].join('|'));
  }
  return `${DATASET_VERSION_ALGO}:${hash.digest('hex').slice(0, 16)}`;
}
