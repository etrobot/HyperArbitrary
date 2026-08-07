import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseAssetCtxArchiveCsv } from '../backend/src/services/assetCtxArchive.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { MarketHistoryRepository } from '../backend/src/services/klineIngest.js';
import { WalkForwardRepository } from '../backend/src/repositories/walkForward.js';
import { runDynamicPortfolioBacktest } from '../backend/src/backtest/dynamicPortfolioEngine.js';
import { HOUR, lagPair, makeBars, makeFunding, syntheticPair } from './helpers.js';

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

test('candle_notional_24h 只选 as-of 前完整 24 根，且排序确定', () => {
  const database = new DatabaseClient(':memory:');
  const history = new MarketHistoryRepository(database);
  const asOf = 48 * HOUR;
  const rows = ['A', 'B', 'FUTURE'].flatMap((symbol) => Array.from({ length: 24 }, (_, index) => ({
    symbol,
    timestamp: 24 * HOUR + index * HOUR,
    closeTimestamp: 25 * HOUR + index * HOUR - 1,
    open: 1,
    high: symbol === 'A' ? 3 : 2,
    low: 1,
    close: symbol === 'A' ? 3 : 2,
    volume: 1,
    estimatedNotionalVolume: symbol === 'A' ? 3 : 2,
  })));
  history.saveCandles(rows);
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
  const restored = repository.universes(runId)[0]!;
  assert.equal(restored.effectiveFrom, 0);
  assert.equal(restored.status, 'degraded');
  assert.equal(restored.estimated, true);
  assert.deepEqual(restored.warnings, ['estimated']);
  database.close();
});

test('动态组合只从生效后的 selection 开仓，并保留 selection 归因', () => {
  const leaderReturns = Array.from({ length: 400 }, (_, index) => Math.sin(index * 0.61) * 0.01 + Math.sin(index * 0.17) * 0.003);
  const followerReturns = lagPair(leaderReturns, 2);
  const pair = syntheticPair('A', 'B', leaderReturns, followerReturns, 2);
  const result = runDynamicPortfolioBacktest({
    schedule: [{
      decisionTime: 120 * HOUR, effectiveFrom: 120 * HOUR, effectiveUntil: 400 * HOUR, marketUniverseId: 'u', researchRunId: 'research-1', status: 'ready', warnings: [], pairs: [{ selectionId: 'selection-1', pairKey: 'A->B', pairId: pair.pairId, decisionTime: 120 * HOUR, effectiveFrom: 120 * HOUR, effectiveUntil: 400 * HOUR, rank: 1, pair, researchRunId: 'research-1', marketUniverseId: 'u' }],
    }],
    series: [{ symbol: 'A', bars: makeBars('A', leaderReturns), funding: makeFunding('A', 400) }, { symbol: 'B', bars: makeBars('B', followerReturns), funding: makeFunding('B', 400) }],
    startTime: 0,
    endTime: 400 * HOUR,
    config: { signalZ: 1, costFloorMultiple: 1, maxPositions: 1, positionPct: 0.2, leverage: 1 },
  });
  assert.ok(result.trades.length > 0);
  assert.ok(result.trades.every((trade) => trade.entryTimestamp > 120 * HOUR));
  assert.ok(result.trades.every((trade) => trade.selectionId === 'selection-1' && trade.selectionRank === 1 && trade.researchRunId === 'research-1'));
  assert.equal(result.selectedPairCount, 1);
  assert.ok((result.signalEvaluatedCount ?? 0) > 0);
  assert.ok((result.signalTriggeredCount ?? 0) > 0);
  assert.equal(result.openedPairCount, result.closedTradeCount);
});
