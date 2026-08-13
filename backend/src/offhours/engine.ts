/**
 * 休市偏离研究 + 回测的编排：把日历、偏离统计和策略状态机串成一次完整任务。
 *
 * 同一套信号跑两遍——带动态对冲与完全不对冲——两条权益曲线并列输出，
 * 因为"动态对冲到底是保护还是磨损"只能靠同信号对照回答。
 */
import { createHash } from 'node:crypto';

import {
  DATASET_VERSION_ALGO,
  OFFHOURS_STRATEGY_VERSION,
} from '../../../shared/constants.js';
import type {
  CandleBar,
  OffHoursConfig,
  OffHoursEquityPoint,
  OffHoursResult,
  OffHoursPortfolioDiagnostics,
  OffHoursSessionStat,
  OffHoursSessionStatus,
  OffHoursSymbolSummary,
  OffHoursTrade,
  StockDailyBar,
} from '../../../shared/types.js';
import type { OffHoursWindow } from './calendar.js';
import { analyzeSession, correlation, mean, median, quantile, type OffHoursSessionSeries } from './deviation.js';
import { computeOffHoursMetrics, runOffHoursSession } from './strategy.js';

export interface OffHoursSymbolInput {
  symbol: string;
  ticker: string;
  bars: CandleBar[];
  /** 交易日 → 正股日 K */
  stockByDate: Map<string, StockDailyBar>;
  /** UTC 整点 → funding 费率 */
  fundingByHour: Map<number, number>;
}

export interface OffHoursEngineInput {
  symbols: OffHoursSymbolInput[];
  windows: OffHoursWindow[];
  tradingDates: string[];
  config: OffHoursConfig;
  windowStart: number;
  windowEnd: number;
  minCoverage: number;
  mismatchLimit: number;
  warnings?: string[];
  completedAt?: string;
}

function countByStatus(stats: OffHoursSessionStat[]): Array<{ status: OffHoursSessionStatus; count: number }> {
  const counts = new Map<OffHoursSessionStatus, number>();
  for (const stat of stats) {
    if (stat.status === 'ok') continue;
    counts.set(stat.status, (counts.get(stat.status) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count);
}

function datasetVersion(input: OffHoursEngineInput): string {
  const hash = createHash('sha256');
  hash.update(`${input.windowStart}|${input.windowEnd}|${JSON.stringify(input.config)}`);
  for (const date of input.tradingDates) hash.update(`d:${date}`);
  for (const symbol of [...input.symbols].sort((a, b) => a.symbol.localeCompare(b.symbol))) {
    const first = symbol.bars[0]?.timestamp ?? 0;
    const last = symbol.bars.at(-1)?.timestamp ?? 0;
    hash.update(`${symbol.symbol}|${symbol.bars.length}|${first}|${last}|${symbol.stockByDate.size}`);
  }
  return `${DATASET_VERSION_ALGO}:${hash.digest('hex').slice(0, 16)}`;
}

interface AnalyzedSymbolSession {
  symbolInput: OffHoursSymbolInput;
  stat: OffHoursSessionStat;
  series: OffHoursSessionSeries | null;
}

interface SelectedEntry {
  symbolInput: OffHoursSymbolInput;
  stat: OffHoursSessionStat;
  series: OffHoursSessionSeries;
  timestamp: number;
  score: number;
  rank: number;
}

function estimatedRoundTripCost(config: OffHoursConfig): number {
  return 2 * (config.feeRate + config.slippageBps / 10_000);
}

/**
 * 每根 5m bar 对尚未入选的标的做截面评分，按扣除退出阈值和交易成本后的绝对偏离边际排序。
 * 每个标的在一个休市段最多入场一次；账户同时受 Top-N 和预留毛敞口约束。
 */
function selectCrossSectionalEntries(
  analyzed: AnalyzedSymbolSession[],
  config: OffHoursConfig,
): { entries: SelectedEntry[]; diagnostics: OffHoursPortfolioDiagnostics } {
  const grossLimit = config.initialCapital * config.grossNotionalPct;
  const reservedPerPosition = Math.max(config.maxCoreNotional, config.maxNotional);
  const capacityByNotional = Math.max(0, Math.floor(grossLimit / reservedPerPosition));
  const capacity = Math.min(config.maxPositions, capacityByNotional);
  const timestamps = [...new Set(analyzed.flatMap((item) => item.series?.bars.map((bar) => bar.timestamp) ?? []))].sort((a, b) => a - b);
  const enteredSymbols = new Set<string>();
  const openUntil = new Map<string, number>();
  const entries: SelectedEntry[] = [];
  let maxConcurrentPositions = 0;
  const minimumScore = config.minExpectedEdge;
  const roundTripCost = estimatedRoundTripCost(config);

  for (const timestamp of timestamps) {
    for (const [symbol, exitTimestamp] of openUntil) {
      if (exitTimestamp <= timestamp) openUntil.delete(symbol);
    }
    const slots = capacity - openUntil.size;
    if (slots <= 0) continue;
    const candidates: Array<Omit<SelectedEntry, 'rank'> & { symbol: string }> = [];
    for (const item of analyzed) {
      if (!item.series || enteredSymbols.has(item.symbolInput.symbol)) continue;
      const series = item.series;
      const index = series.bars.findIndex((bar) => bar.timestamp === timestamp);
      if (index < 0 || index === series.bars.length - 1) continue;
      const bar = series.bars[index]!;
      const deviation = series.deviations[index]!;
      if (Math.abs(deviation) < config.entryDeviation) continue;
      const score = Math.abs(deviation) - config.exitDeviation - roundTripCost;
      if (score < minimumScore) continue;
      const fundingRate = item.symbolInput.fundingByHour.get(Math.floor(timestamp / 3_600_000) * 3_600_000);
      if (fundingRate !== undefined && Math.abs(fundingRate) > config.maxFunding) continue;
      if (bar.estimatedNotionalVolume < config.minBarNotional) continue;
      candidates.push({ ...item, series, timestamp, score, symbol: item.symbolInput.symbol });
    }
    candidates.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
    for (let index = 0; index < Math.min(slots, candidates.length); index += 1) {
      const candidate = candidates[index]!;
      const entry: SelectedEntry = { ...candidate, rank: index + 1 };
      const simulated = runOffHoursSession({
        symbol: entry.symbolInput.symbol,
        ticker: entry.symbolInput.ticker,
        sessionDate: entry.stat.sessionDate,
        series: entry.series,
        config,
        fundingByHour: entry.symbolInput.fundingByHour,
        hedgeEnabled: true,
        selectedEntry: { timestamp: entry.timestamp, score: entry.score, rank: entry.rank },
      })[0];
      if (!simulated) continue;
      entries.push(entry);
      enteredSymbols.add(entry.symbolInput.symbol);
      openUntil.set(entry.symbolInput.symbol, simulated.exitTimestamp);
    }
    maxConcurrentPositions = Math.max(maxConcurrentPositions, openUntil.size);
  }

  return {
    entries,
    diagnostics: {
      maxConcurrentPositions,
      maxReservedGrossNotional: maxConcurrentPositions * reservedPerPosition,
      grossNotionalLimit: grossLimit,
    },
  };
}

export function runOffHoursAnalysis(input: OffHoursEngineInput): OffHoursResult {
  const { config } = input;
  const sessions: OffHoursSessionStat[] = [];
  const trades: OffHoursTrade[] = [];
  const noHedgeTrades: OffHoursTrade[] = [];
  const summaries: OffHoursSymbolSummary[] = [];
  const warnings = [...(input.warnings ?? [])];
  const analyzedBySymbol = new Map<string, AnalyzedSymbolSession[]>();

  for (const symbolInput of input.symbols) {
    const symbolStats: OffHoursSessionStat[] = [];
    const symbolAnalyzed: AnalyzedSymbolSession[] = [];

    for (const window of input.windows) {
      const analysis = analyzeSession({
        symbol: symbolInput.symbol,
        ticker: symbolInput.ticker,
        window,
        bars: symbolInput.bars,
        stockByDate: symbolInput.stockByDate,
        config,
        minCoverage: input.minCoverage,
        mismatchLimit: input.mismatchLimit,
      });
      symbolStats.push(analysis.stat);
      symbolAnalyzed.push({ symbolInput, stat: analysis.stat, series: analysis.series });
    }

    const usable = symbolStats.filter((stat) => stat.status === 'ok');
    const maxAbsDeviations = usable.map((stat) => stat.maxAbsDeviationPct).filter((value): value is number => value !== null);
    const annualizedVols = usable.map((stat) => stat.annualizedVolPct).filter((value): value is number => value !== null);
    const triggered = usable.filter((stat) => stat.triggered);
    const gaps = usable.map((stat) => stat.nextOpenGapPct).filter((value): value is number => value !== null);
    const gapPairs = usable.filter((stat) => stat.terminalDeviationPct !== null && stat.nextOpenGapPct !== null);

    summaries.push({
      symbol: symbolInput.symbol,
      ticker: symbolInput.ticker,
      sessionCount: symbolStats.length,
      usableSessionCount: usable.length,
      excludedSessions: countByStatus(symbolStats),
      meanMaxAbsDeviationPct: mean(maxAbsDeviations),
      medianMaxAbsDeviationPct: median(maxAbsDeviations),
      p90MaxAbsDeviationPct: quantile(maxAbsDeviations, 0.9),
      meanAnnualizedVolPct: mean(annualizedVols),
      triggeredSessionCount: triggered.length,
      triggerRate: usable.length ? triggered.length / usable.length : null,
      revertRate: triggered.length ? triggered.filter((stat) => stat.reverted).length / triggered.length : null,
      meanAbsNextOpenGapPct: mean(gaps.map((value) => Math.abs(value))),
      gapCorrelation: correlation(
        gapPairs.map((stat) => stat.terminalDeviationPct!),
        gapPairs.map((stat) => stat.nextOpenGapPct!),
      ),
      strategy: computeOffHoursMetrics([], sessionPnls([], input.windows), config.initialCapital),
      noHedgeStrategy: computeOffHoursMetrics([], sessionPnls([], input.windows), config.initialCapital),
    });

    sessions.push(...symbolStats);
    analyzedBySymbol.set(symbolInput.symbol, symbolAnalyzed);
  }

  let maxConcurrentPositions = 0;
  let maxReservedGrossNotional = 0;
  const grossNotionalLimit = config.initialCapital * config.grossNotionalPct;
  for (const window of input.windows) {
    const analyzed = input.symbols
      .map((symbolInput) => analyzedBySymbol.get(symbolInput.symbol)?.find((item) => item.stat.sessionDate === window.sessionDate))
      .filter((item): item is AnalyzedSymbolSession => item !== undefined);
    const selection = selectCrossSectionalEntries(analyzed, config);
    maxConcurrentPositions = Math.max(maxConcurrentPositions, selection.diagnostics.maxConcurrentPositions);
    maxReservedGrossNotional = Math.max(maxReservedGrossNotional, selection.diagnostics.maxReservedGrossNotional);
    for (const entry of selection.entries) {
      const shared = {
        symbol: entry.symbolInput.symbol,
        ticker: entry.symbolInput.ticker,
        sessionDate: window.sessionDate,
        series: entry.series,
        config,
        fundingByHour: entry.symbolInput.fundingByHour,
        selectedEntry: { timestamp: entry.timestamp, score: entry.score, rank: entry.rank },
      };
      trades.push(...runOffHoursSession({ ...shared, hedgeEnabled: true }));
      noHedgeTrades.push(...runOffHoursSession({ ...shared, hedgeEnabled: false }));
    }
  }

  for (const summary of summaries) {
    const symbolTrades = trades.filter((trade) => trade.symbol === summary.symbol);
    const symbolNoHedgeTrades = noHedgeTrades.filter((trade) => trade.symbol === summary.symbol);
    summary.strategy = computeOffHoursMetrics(symbolTrades, sessionPnls(symbolTrades, input.windows), config.initialCapital);
    summary.noHedgeStrategy = computeOffHoursMetrics(symbolNoHedgeTrades, sessionPnls(symbolNoHedgeTrades, input.windows), config.initialCapital);
  }

  trades.sort((a, b) => a.exitTimestamp - b.exitTimestamp || a.symbol.localeCompare(b.symbol));
  noHedgeTrades.sort((a, b) => a.exitTimestamp - b.exitTimestamp || a.symbol.localeCompare(b.symbol));
  sessions.sort((a, b) => a.windowStart - b.windowStart || a.symbol.localeCompare(b.symbol));

  const hedgedPnls = sessionPnls(trades, input.windows);
  const noHedgePnls = sessionPnls(noHedgeTrades, input.windows);
  const equity: OffHoursEquityPoint[] = [];
  let hedgedEquity = config.initialCapital;
  let noHedgeEquity = config.initialCapital;
  for (let index = 0; index < input.windows.length; index += 1) {
    const window = input.windows[index]!;
    hedgedEquity += hedgedPnls[index] ?? 0;
    noHedgeEquity += noHedgePnls[index] ?? 0;
    equity.push({ timestamp: window.windowEnd, sessionDate: window.sessionDate, equity: hedgedEquity, noHedgeEquity });
  }

  if (!input.windows.length) warnings.push('可用交易日不足两天，无法构造任何休市段');
  if (input.windows.length && input.windows.length < 5) {
    warnings.push(`只有 ${input.windows.length} 个休市段，样本过小，结果不具统计意义`);
  }
  if (config.maxNotional > grossNotionalLimit) {
    warnings.push('单仓预留敞口高于组合毛敞口上限，当前配置不会产生交易');
  }

  return {
    config,
    symbols: summaries,
    sessions,
    trades,
    equity,
    portfolio: computeOffHoursMetrics(trades, hedgedPnls, config.initialCapital),
    noHedgePortfolio: computeOffHoursMetrics(noHedgeTrades, noHedgePnls, config.initialCapital),
    portfolioDiagnostics: { maxConcurrentPositions, maxReservedGrossNotional, grossNotionalLimit },
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    tradingDates: input.tradingDates,
    warnings,
    strategyVersion: OFFHOURS_STRATEGY_VERSION,
    datasetVersion: datasetVersion(input),
    completedAt: input.completedAt ?? new Date().toISOString(),
  };
}

/** 按休市段顺序汇总每段的净盈亏；空段补 0，保证权益曲线与日历对齐。 */
function sessionPnls(trades: OffHoursTrade[], windows: OffHoursWindow[]): number[] {
  const byDate = new Map<string, number>();
  for (const trade of trades) {
    byDate.set(trade.sessionDate, (byDate.get(trade.sessionDate) ?? 0) + trade.pnl);
  }
  return windows.map((window) => byDate.get(window.sessionDate) ?? 0);
}
