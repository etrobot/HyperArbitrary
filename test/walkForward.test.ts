import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseAssetCtxArchiveCsv } from '../backend/src/services/assetCtxArchive.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { MarketHistoryRepository } from '../backend/src/services/klineIngest.js';
import { WalkForwardRepository } from '../backend/src/repositories/walkForward.js';
import { ResearchRunTaskRepository } from '../backend/src/repositories/runs.js';
import { runDynamicPortfolioBacktest } from '../backend/src/backtest/dynamicPortfolioEngine.js';
import { WalkForwardManager } from '../backend/src/services/walkForwardManager.js';
import { requiredResearchBars } from '../backend/src/research/requirements.js';
import { BAR, HOUR, lagPair, makeBars, makeFunding, syntheticPair } from './helpers.js';
import { DAY_MS } from '../shared/constants.js';

test('官方 asset_ctxs CSV 解析字段、单位并拒绝重复记录', () => {
  const report = parseAssetCtxArchiveCsv({
    date: '20260805',
    text: 'timestamp,symbol,dayNtlVlm\n1722816000,BTC,100\n1722816000000,ETH,50\n',
  });
  assert.equal(report.rowCount, 2);
  assert.equal(report.symbolCount, 2);
  assert.equal(report.records[0]?.timestamp, 1722816000000);
  assert.throws(() => parseAssetCtxArchiveCsv({ date: '20260805', text: 'timestamp,symbol,dayNtlVlm\n1,A,1\n1,A,2\n' }), /重复/);
});

test('daily_candle_notional 只读取前一个完整 UTC 日的独立日 K，且排序确定', () => {
  const database = new DatabaseClient(':memory:');
  const history = new MarketHistoryRepository(database);
  const asOf = 2 * DAY_MS;
  history.saveDailyCandles(['A', 'B', 'FUTURE'].map((symbol) => ({
    symbol,
    timestamp: DAY_MS,
    closeTimestamp: 2 * DAY_MS - 1,
    open: 1,
    high: symbol === 'A' ? 3 : 2,
    low: 1,
    close: symbol === 'A' ? 3 : 2,
    volume: 1,
    estimatedNotionalVolume: symbol === 'A' ? 3 : 2,
  })));
  history.saveDailyCandles([{
    symbol: 'CURRENT_DAY', timestamp: 2 * DAY_MS, closeTimestamp: 3 * DAY_MS - 1,
    open: 1, high: 9, low: 1, close: 9, volume: 1, estimatedNotionalVolume: 9,
  }]);
  history.saveCandles([{
    symbol: 'FIVE_MINUTE_ONLY', timestamp: DAY_MS, closeTimestamp: DAY_MS + BAR - 1,
    open: 1, high: 10, low: 1, close: 10, volume: 1, estimatedNotionalVolume: 10,
  }]);
  assert.deepEqual(history.dailyCandleNotional(asOf, 50).map((row) => row.symbol), ['A', 'B', 'FUTURE']);
  assert.deepEqual(history.dailyCandleNotional(DAY_MS, 50), []);
  // asOf 落在「未收盘的当天」时，应能回退到最近完整日
  assert.equal(history.latestCompleteDailyUniverseDay(asOf + DAY_MS / 2, 3), DAY_MS);
  assert.deepEqual(history.dailyCandleNotionalOnDay(DAY_MS, asOf + DAY_MS / 2, 50).map((row) => row.symbol), ['A', 'B', 'FUTURE']);
  database.close();
});

test('每日市场池和 selection 可按 run 持久化并恢复审计字段', () => {
  const database = new DatabaseClient(':memory:');
  const repository = new WalkForwardRepository(database);
  const request = { startTime: 0, endTime: 2 * HOUR, decisionTimeUtcHour: 0 as const, rebalanceEveryDays: 1 as const, topPairsPerDay: 2, marketUniverseMode: 'daily_candle_notional' as const, fallbackPolicy: 'strict' as const };
  const runId = repository.create(request);
  repository.saveUniverse(runId, {
    id: 'universe:daily:0', runId, decisionTime: 0, effectiveFrom: 0, requestedSource: 'daily_candle_notional', actualSource: 'daily_candle_notional', source: 'daily_candle_notional', symbols: ['A', 'B'], estimatedNotionalBySymbol: { A: 10, B: 9 }, capturedAt: null, ageMs: null, coverageRatio: 1, hash: 'hash', status: 'degraded', fallbackReason: 'recorded_snapshot stale', estimated: true, warnings: ['estimated'],
  });
  repository.saveSelection(runId, {
    decisionTime: 0,
    effectiveFrom: 0,
    effectiveUntil: HOUR,
    marketUniverseId: 'universe:daily:0',
    researchRunId: null,
    status: 'empty',
    pairs: [],
    warnings: ['no overlap'],
    requestedSymbolCount: 2,
    readySymbolCount: 1,
    excludedSymbolCount: 1,
    dataCutoff: 0,
    datasetVersion: null,
  });
  const restored = repository.universes(runId)[0]!;
  assert.equal(restored.effectiveFrom, 0);
  assert.equal(restored.status, 'degraded');
  assert.equal(restored.estimated, true);
  assert.deepEqual(restored.warnings, ['estimated']);
  const restoredSelection = repository.selections(runId)[0]!;
  assert.equal(restoredSelection.requestedSymbolCount, 2);
  assert.equal(restoredSelection.readySymbolCount, 1);
  assert.equal(restoredSelection.excludedSymbolCount, 1);
  database.close();
});

test('日内 walk-forward 先回补全市场日 K，再只为日 K Top 50 回补 5m', async () => {
  const database = new DatabaseClient(':memory:');
  const repository = new WalkForwardRepository(database);
  const history = new MarketHistoryRepository(database);
  const researchRuns = new ResearchRunTaskRepository(database);
  const dayStart = Date.UTC(2026, 0, 10);
  const startTime = dayStart + 7 * HOUR;
  const endTime = startTime + 3 * HOUR;
  const researchConfig = {
    lookbackBars: 40,
    maxLagBars: 2,
    minOverlapBars: 10,
    trainRatio: 0.6,
    fdrQ: 1,
    permutations: 0,
    maxPairs: 10,
    minLagEdge: 0,
  };
  const rollingOptions = { folds: 1, trend: false };
  const allSymbols = Array.from({ length: 51 }, (_, index) => `S${String(index).padStart(2, '0')}`);
  let capturedStartTime: number | null = null;
  let fiveMinuteSymbols: string[] = [];
  const manager = new WalkForwardManager(
    repository,
    { allKnownSymbols: () => allSymbols } as never,
    history,
    {
      backfillSymbols: async (symbols: string[], options: { startTime: number; includeDailyCandles?: boolean }) => {
        capturedStartTime = options.startTime;
        if (options.includeDailyCandles) {
          history.saveDailyCandles(allSymbols.map((symbol, index) => ({
            symbol,
            timestamp: dayStart - DAY_MS,
            closeTimestamp: dayStart - 1,
            open: 1,
            high: 2,
            low: 1,
            close: 2,
            volume: 1,
            estimatedNotionalVolume: allSymbols.length - index,
          })));
          return { requested: symbols.length, completed: symbols.length, failed: 0, candlesSaved: 0, dailyCandlesSaved: symbols.length, fundingSaved: 0, results: [] };
        }
        fiveMinuteSymbols = symbols;
        throw new Error('stop after capturing 5m universe');
      },
    } as never,
    researchRuns,
  );
  const created = manager.create({
    startTime,
    endTime,
    decisionTimeUtcHour: 0,
    rebalanceEveryDays: 1,
    topPairsPerDay: 2,
    marketUniverseMode: 'daily_candle_notional',
    fallbackPolicy: 'strict',
    researchConfig,
    rollingOptions,
    backfill: true,
  });
  for (let attempt = 0; attempt < 100 && repository.get(created.id)?.status !== 'failed'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const requiredBars = requiredResearchBars(researchConfig, rollingOptions);
  assert.equal(capturedStartTime, dayStart - requiredBars * BAR);
  assert.equal(fiveMinuteSymbols.length, 50);
  assert.ok(!fiveMinuteSymbols.includes('S50'));
  assert.equal(repository.get(created.id)?.status, 'failed');
  database.close();
});

test('每日滚动评分后按 score 取 Top K 并交给动态组合回测', async () => {
  const database = new DatabaseClient(':memory:');
  const repository = new WalkForwardRepository(database);
  const history = new MarketHistoryRepository(database);
  const researchRuns = new ResearchRunTaskRepository(database);
  const dayStart = Date.UTC(2026, 0, 10);
  const endTime = dayStart + 2 * DAY_MS;
  const barStart = dayStart - 320 * BAR;
  const length = 320 + 2 * 24 * 12;
  const leader = Array.from({ length }, (_, index) => Math.sin(index * 0.61) * 0.01 + Math.sin(index * 0.17) * 0.003);
  history.saveCandles([
    ...makeBars('A', leader, barStart),
    ...makeBars('B', lagPair(leader, 2), barStart),
    ...makeBars('C', leader.map((value, index) => value * 0.3 + Math.cos(index * 0.37) * 0.004), barStart),
  ]);
  for (const timestamp of [dayStart - DAY_MS, dayStart]) {
    history.saveDailyCandles(['A', 'B', 'C'].map((symbol, index) => ({
      symbol,
      timestamp,
      closeTimestamp: timestamp + DAY_MS - 1,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 100 - index,
      estimatedNotionalVolume: 10_000 - index,
    })));
  }
  const manager = new WalkForwardManager(
    repository,
    { allKnownSymbols: () => ['A', 'B', 'C'] } as never,
    history,
    { backfillSymbols: async () => { throw new Error('backfill should be disabled'); } } as never,
    researchRuns,
  );
  try {
    const created = manager.create({
      startTime: dayStart,
      endTime,
      decisionTimeUtcHour: 0,
      rebalanceEveryDays: 1,
      topPairsPerDay: 1,
      marketUniverseMode: 'daily_candle_notional',
      fallbackPolicy: 'strict',
      researchConfig: {
        lookbackBars: 120,
        maxLagBars: 2,
        minOverlapBars: 60,
        trainRatio: 0.6,
        fdrQ: 1,
        permutations: 0,
        maxPairs: 10,
        minLagEdge: 0,
      },
      rollingOptions: { folds: 1, trend: false },
      backfill: false,
      backtestConfig: { signalZ: 0.5, costFloorMultiple: 0, trendFilter: 'off' },
    });
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const status = repository.get(created.id)?.status;
      if (status && !['queued', 'running'].includes(status)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const run = repository.get(created.id);
    assert.equal(run?.status, 'completed');
    assert.ok(run?.result);
    assert.equal(run.result.dailySelectionStats.readyDays, 2);
    assert.equal(run.result.selections.length, 2);
    assert.ok(run.result.selections.every((selection) => selection.status === 'ready' && selection.pairs.length === 1));
    assert.ok(run.result.selections.every((selection) => selection.pairs[0]?.rank === 1));
    assert.equal(run.result.selectedPairCount, 2);
    assert.ok(run.result.warnings.every((warning) => !warning.includes('每日研究没有产生可评分配对')));
  } finally {
    database.close();
  }
});

test('动态组合只从生效后的 selection 开仓，并保留 selection 归因', () => {
  const leaderReturns = Array.from({ length: 400 }, (_, index) => Math.sin(index * 0.61) * 0.01 + Math.sin(index * 0.17) * 0.003);
  const followerReturns = lagPair(leaderReturns, 2);
  const pair = syntheticPair('A', 'B', leaderReturns, followerReturns, 2);
  const result = runDynamicPortfolioBacktest({
    schedule: [{
      decisionTime: 120 * BAR, effectiveFrom: 120 * BAR, effectiveUntil: 400 * BAR, marketUniverseId: 'u', researchRunId: 'research-1', status: 'ready', warnings: [], pairs: [{ selectionId: 'selection-1', pairKey: 'A->B', pairId: pair.pairId, decisionTime: 120 * BAR, effectiveFrom: 120 * BAR, effectiveUntil: 400 * BAR, rank: 1, pair, researchRunId: 'research-1', marketUniverseId: 'u' }],
    }],
    series: [{ symbol: 'A', bars: makeBars('A', leaderReturns), funding: makeFunding('A', 400) }, { symbol: 'B', bars: makeBars('B', followerReturns), funding: makeFunding('B', 400) }],
    startTime: 0,
    endTime: 400 * BAR,
    config: { signalZ: 1, costFloorMultiple: 1, maxPositions: 1, positionPct: 0.2, leverage: 1 },
  });
  assert.ok(result.trades.length > 0);
  assert.ok(result.trades.every((trade) => trade.entryTimestamp > 120 * BAR));
  assert.ok(result.trades.every((trade) => trade.selectionId === 'selection-1' && trade.selectionRank === 1 && trade.researchRunId === 'research-1'));
  assert.equal(result.selectedPairCount, 1);
  assert.ok((result.signalEvaluatedCount ?? 0) > 0);
  assert.ok((result.signalTriggeredCount ?? 0) > 0);
  assert.equal(result.openedPairCount, result.closedTradeCount);
});

test('全部 selection 不可用时准确提示未执行滚动评分', () => {
  const result = runDynamicPortfolioBacktest({
    schedule: [{
      decisionTime: 0,
      effectiveFrom: 0,
      effectiveUntil: DAY_MS,
      marketUniverseId: 'u',
      researchRunId: null,
      status: 'unavailable',
      warnings: ['历史行情覆盖不足'],
      pairs: [],
    }],
    series: [],
    startTime: 0,
    endTime: DAY_MS,
  });
  assert.ok(result.warnings.some((warning) => warning.includes('行情/市场池不可用') && warning.includes('未执行滚动评分')));
  assert.ok(result.warnings.every((warning) => !warning.includes('每日研究没有产生可评分配对')));
});

test('全部 selection 为空时明确表示动态组合回测已完成而非未启动', () => {
  const result = runDynamicPortfolioBacktest({
    schedule: [{
      decisionTime: 0,
      effectiveFrom: 0,
      effectiveUntil: DAY_MS,
      marketUniverseId: 'u',
      researchRunId: 'research-1',
      status: 'empty',
      warnings: ['当日滚动评分已执行'],
      pairs: [],
    }],
    series: [],
    startTime: 0,
    endTime: DAY_MS,
  });
  assert.ok(result.warnings.some((warning) => warning.includes('滚动评分已执行') && warning.includes('动态组合回测已完成') && warning.includes('交易数为 0')));
  assert.ok(result.warnings.every((warning) => !warning.includes('未启动动态组合回测')));
});

test('混合空 selection 与不可用日期时分别说明研究和数据状态', () => {
  const result = runDynamicPortfolioBacktest({
    schedule: [
      {
        decisionTime: 0,
        effectiveFrom: 0,
        effectiveUntil: DAY_MS,
        marketUniverseId: 'u-empty',
        researchRunId: 'research-1',
        status: 'empty',
        warnings: ['当日滚动评分已执行'],
        pairs: [],
      },
      {
        decisionTime: DAY_MS,
        effectiveFrom: DAY_MS,
        effectiveUntil: 2 * DAY_MS,
        marketUniverseId: 'u-unavailable',
        researchRunId: null,
        status: 'unavailable',
        warnings: ['市场池不可用'],
        pairs: [],
      },
    ],
    series: [],
    startTime: 0,
    endTime: 2 * DAY_MS,
  });
  assert.ok(result.warnings.some((warning) => warning.includes('已执行滚动评分') && warning.includes('不可用') && warning.includes('未执行滚动评分')));
  assert.ok(result.warnings.every((warning) => !warning.includes('每日研究没有产生可评分配对')));
});

test('动态组合按真实 5m 收盘边界计算 maxHoldBars', () => {
  const leaderReturns = Array.from({ length: 220 }, (_, index) => Math.sin(index * 0.61) * 0.01 + Math.sin(index * 0.17) * 0.003);
  const followerReturns = leaderReturns.map((_value, index) => index < 2 ? 0 : (leaderReturns[index - 2] ?? 0) * 0.9);
  const pair = syntheticPair('A', 'B', leaderReturns, followerReturns, 2);
  const result = runDynamicPortfolioBacktest({
    schedule: [{
      decisionTime: 120 * BAR,
      effectiveFrom: 120 * BAR,
      effectiveUntil: 220 * BAR,
      marketUniverseId: 'u',
      researchRunId: 'research-1',
      status: 'ready',
      warnings: [],
      pairs: [{
        selectionId: 'selection-1', pairKey: 'A->B', pairId: pair.pairId,
        decisionTime: 120 * BAR, effectiveFrom: 120 * BAR, effectiveUntil: 220 * BAR,
        rank: 1, pair, researchRunId: 'research-1', marketUniverseId: 'u',
      }],
    }],
    series: [{ symbol: 'A', bars: makeBars('A', leaderReturns) }, { symbol: 'B', bars: makeBars('B', followerReturns) }],
    startTime: 0,
    endTime: 220 * BAR,
    config: {
      feeRate: 0,
      slippageBps: 0,
      positionPct: 0.2,
      maxPositions: 1,
      maxSymbolExposurePct: 1,
      grossNotionalPct: 2,
      signalZ: 0.01,
      maxHoldBars: 2,
      takeProfitSigmaMult: 100_000,
      stopLossSigmaMult: 100_000,
      costFloorMultiple: 0,
    },
  });
  const trade = result.trades.find((item) => item.exitReason === 'timeout');
  assert.ok(trade);
  assert.equal(trade.heldBars, 2);
  assert.equal(trade.exitTimestamp - trade.entryTimestamp, 2 * BAR);
});
