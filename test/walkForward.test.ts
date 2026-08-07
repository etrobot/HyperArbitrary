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
import { BARS_PER_DAY } from '../shared/constants.js';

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

test('candle_notional_24h 只选 as-of 前完整 96 根 15m bar，且排序确定', () => {
  const database = new DatabaseClient(':memory:');
  const history = new MarketHistoryRepository(database);
  const asOf = 48 * HOUR;
  const rows = ['A', 'B', 'FUTURE'].flatMap((symbol) => Array.from({ length: BARS_PER_DAY }, (_, index) => ({
    symbol,
    timestamp: 24 * HOUR + index * BAR,
    closeTimestamp: 24 * HOUR + (index + 1) * BAR - 1,
    open: 1,
    high: symbol === 'A' ? 3 : 2,
    low: 1,
    close: symbol === 'A' ? 3 : 2,
    volume: 1,
    estimatedNotionalVolume: symbol === 'A' ? 3 : 2,
  })));
  history.saveCandles(rows);
  history.saveCandles(Array.from({ length: BARS_PER_DAY - 1 }, (_, index) => ({
    symbol: 'GAPPED', timestamp: 24 * HOUR + index * BAR, closeTimestamp: 24 * HOUR + (index + 1) * BAR - 1,
    open: 1, high: 4, low: 1, close: 4, volume: 1, estimatedNotionalVolume: 4,
  })));
  const legacyInsert = database.db.prepare(`
    INSERT INTO candles
      (symbol, timestamp, close_timestamp, interval, open, high, low, close, volume, estimated_notional_volume)
    VALUES (?, ?, ?, '1h', 1, 5, 1, 5, 1, 5)
  `);
  for (let index = 0; index < 24; index += 1) {
    legacyInsert.run('LEGACY_1H', 24 * HOUR + index * HOUR, 25 * HOUR + index * HOUR - 1);
  }
  assert.deepEqual(history.candleNotional24h(asOf, 50).map((row) => row.symbol), ['A', 'B', 'FUTURE']);
  assert.deepEqual(history.candleNotional24h(24 * HOUR, 50), []);
  database.close();
});

test('每日市场池和 selection 可按 run 持久化并恢复审计字段', () => {
  const database = new DatabaseClient(':memory:');
  const repository = new WalkForwardRepository(database);
  const request = { startTime: 0, endTime: 2 * HOUR, decisionTimeUtcHour: 0 as const, rebalanceEveryDays: 1 as const, topPairsPerDay: 2, marketUniverseMode: 'candle_notional_24h' as const, fallbackPolicy: 'strict' as const };
  const runId = repository.create(request);
  repository.saveUniverse(runId, {
    id: 'universe:candle:0', runId, decisionTime: 0, effectiveFrom: 0, requestedSource: 'candle_notional_24h', actualSource: 'candle_notional_24h', source: 'candle_notional_24h', symbols: ['A', 'B'], estimatedNotionalBySymbol: { A: 10, B: 9 }, capturedAt: null, ageMs: null, coverageRatio: 1, hash: 'hash', status: 'degraded', fallbackReason: 'recorded_snapshot stale', estimated: true, warnings: ['estimated'],
  });
  repository.saveSelection(runId, {
    decisionTime: 0,
    effectiveFrom: 0,
    effectiveUntil: HOUR,
    marketUniverseId: 'universe:candle:0',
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

test('日内开始的 walk-forward 从首个 UTC 决策点向前预热', async () => {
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
  let capturedStartTime: number | null = null;
  const manager = new WalkForwardManager(
    repository,
    { allKnownSymbols: () => ['A', 'B'] } as never,
    history,
    {
      backfillSymbols: async (_symbols: string[], options: { startTime: number }) => {
        capturedStartTime = options.startTime;
        throw new Error('stop after capturing history window');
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
    marketUniverseMode: 'candle_notional_24h',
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
  assert.equal(repository.get(created.id)?.status, 'failed');
  database.close();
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
