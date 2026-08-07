import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DatabaseClient } from '../backend/src/db/client.js';
import type { HyperliquidClient } from '../backend/src/services/hyperliquid.js';
import {
  HistoryIngestService,
  MarketHistoryRepository,
} from '../backend/src/services/klineIngest.js';
import { BAR_MS, BARS_PER_DAY, BARS_PER_HOUR, HOUR_MS } from '../shared/constants.js';

const BAR = BAR_MS;
const HOUR = HOUR_MS;

function candleRow(timestamp: number): Record<string, string> {
  return {
    t: String(timestamp),
    T: String(timestamp + BAR - 1),
    o: '100',
    h: '101',
    l: '99',
    c: '100.5',
    v: '1000',
  };
}

class FakeClient {
  now: number;
  candleCalls = 0;
  fundingCalls = 0;

  constructor(now: number) {
    this.now = now;
  }

  async candleSnapshot(_symbol: string, startTime: number, endTime: number): Promise<unknown[]> {
    this.candleCalls += 1;
    const rows: unknown[] = [];
    for (let timestamp = startTime; timestamp < endTime; timestamp += BAR) {
      if (timestamp >= this.now) break;
      rows.push(candleRow(timestamp));
    }
    return rows;
  }

  async fundingHistory(_symbol: string, startTime: number, endTime: number): Promise<unknown[]> {
    this.fundingCalls += 1;
    const rows: unknown[] = [];
    for (let timestamp = startTime; timestamp < endTime; timestamp += HOUR) {
      if (timestamp >= this.now) break;
      rows.push({ time: String(timestamp), fundingRate: '0.0001' });
    }
    return rows;
  }
}

function setup(now: number) {
  const database = new DatabaseClient(':memory:');
  const repository = new MarketHistoryRepository(database);
  const client = new FakeClient(now);
  const ingest = new HistoryIngestService(client as unknown as HyperliquidClient, repository);
  return { database, repository, client, ingest };
}

/** 对齐到整点，避免最末一根 bar 的 close 落在"未收盘"过滤里。 */
function alignedNow(): number {
  return Math.floor(Date.now() / HOUR) * HOUR;
}

test('并发回补一组合约的 candles 与 funding', async () => {
  const now = alignedNow();
  const { database, repository, client, ingest } = setup(now);
  try {
    const endTime = now;
    const startTime = endTime - 24 * HOUR;
    const progress: number[] = [];
    const summary = await ingest.backfillSymbols(['AAA', 'BBB'], { startTime, endTime, concurrency: 2, requestGapMs: 0, onSymbolCompleted: (_result, completed) => progress.push(completed) });
    assert.equal(summary.requested, 2);
    assert.equal(summary.completed, 2);
    assert.equal(summary.failed, 0);
    assert.equal(summary.candlesSaved, 2 * BARS_PER_DAY);
    assert.equal(client.candleCalls, 2); // 两个合约各一次 candleSnapshot
    assert.equal(client.fundingCalls, 2); // 两个合约各一次 fundingHistory
    assert.deepEqual(progress, [1, 2]);
    assert.equal(repository.candles(['AAA'], startTime, endTime).length, BARS_PER_DAY);
    assert.equal(repository.funding('BBB', startTime, endTime).length, 24);
  } finally {
    database.close();
  }
});

test('研究选池可只回补 candles，入选后再单独回补 funding', async () => {
  const now = alignedNow();
  const { database, repository, client, ingest } = setup(now);
  try {
    const endTime = now;
    const startTime = endTime - 24 * HOUR;
    const candles = await ingest.backfillSymbols(['AAA'], { startTime, endTime, requestGapMs: 0, includeFunding: false });
    assert.equal(candles.candlesSaved, BARS_PER_DAY);
    assert.equal(candles.fundingSaved, 0);
    assert.equal(client.candleCalls, 1);
    assert.equal(client.fundingCalls, 0);
    const funding = await ingest.backfillSymbols(['AAA'], { startTime, endTime, requestGapMs: 0, includeCandles: false });
    assert.equal(funding.candlesSaved, 0);
    assert.equal(funding.fundingSaved, 24);
    assert.equal(client.candleCalls, 1);
    assert.equal(client.fundingCalls, 1);
    assert.equal(repository.funding('AAA', startTime, endTime).length, 24);
  } finally {
    database.close();
  }
});

test('读取旧库 funding 时归一到 candle 的 UTC 小时桶', () => {
  const now = alignedNow();
  const { database, repository } = setup(now);
  try {
    const timestamp = now - HOUR + 37;
    repository.saveFunding([{ symbol: 'JITTER', timestamp, fundingRate: 0.0001 }]);
    assert.deepEqual(repository.funding('JITTER', now - 2 * HOUR, now), [{ symbol: 'JITTER', timestamp: now - HOUR, fundingRate: 0.0001 }]);
  } finally {
    database.close();
  }
});

test('读取旧库中同一小时的毫秒抖动 funding 时合并而不使任务失败', () => {
  const now = alignedNow();
  const { database, repository } = setup(now);
  try {
    const timestamp = now - HOUR;
    database.db.prepare('INSERT INTO funding_rates (symbol, timestamp, funding_rate) VALUES (?, ?, ?)').run('DUP', timestamp, 0.0001);
    database.db.prepare('INSERT INTO funding_rates (symbol, timestamp, funding_rate) VALUES (?, ?, ?)').run('DUP', timestamp + 73, 0.0003);
    const funding = repository.funding('DUP', now - 2 * HOUR, now);
    assert.equal(funding.length, 1);
    assert.equal(funding[0]?.symbol, 'DUP');
    assert.equal(funding[0]?.timestamp, timestamp);
    assert.ok(Math.abs((funding[0]?.fundingRate ?? 0) - 0.0002) < 1e-12);
    assert.equal(repository.countFunding('DUP', now - 2 * HOUR, now), 1);
  } finally {
    database.close();
  }
});

test('旧 15m/1h 与 5m candle 混存时所有行情读取只返回 5m', () => {
  const now = alignedNow();
  const { database, repository } = setup(now);
  try {
    const timestamp = now - HOUR;
    repository.saveCandles([{
      symbol: 'MIXED', timestamp, closeTimestamp: timestamp + BAR - 1,
      open: 100, high: 102, low: 99, close: 101, volume: 10, estimatedNotionalVolume: 1_010,
    }]);
    database.db.prepare(`
      INSERT INTO candles
        (symbol, timestamp, close_timestamp, interval, open, high, low, close, volume, estimated_notional_volume)
      VALUES (?, ?, ?, '1h', ?, ?, ?, ?, ?, ?)
    `).run('MIXED', timestamp, timestamp + HOUR - 1, 200, 202, 198, 201, 20, 4_020);
    database.db.prepare(`
      INSERT INTO candles
        (symbol, timestamp, close_timestamp, interval, open, high, low, close, volume, estimated_notional_volume)
      VALUES (?, ?, ?, '15m', ?, ?, ?, ?, ?, ?)
    `).run('MIXED', timestamp, timestamp + 15 * 60_000 - 1, 300, 302, 298, 301, 30, 9_030);

    const rows = repository.candles(['MIXED'], timestamp, now);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.close, 101);
    assert.equal(repository.countCandles('MIXED', timestamp, now), 1);
    assert.equal(repository.latestCandleTimestamp('MIXED'), timestamp);
    assert.equal(repository.earliestCandleTimestamp('MIXED'), timestamp);
  } finally {
    database.close();
  }
});

test('窗口已覆盖时重复执行不再请求（幂等）', async () => {
  const now = alignedNow();
  const { database, repository, client, ingest } = setup(now);
  try {
    const endTime = now;
    const startTime = endTime - 24 * HOUR;
    await ingest.backfillSymbols(['AAA'], { startTime, endTime, concurrency: 1, requestGapMs: 0 });
    const callsBefore = client.candleCalls;
    const summary = await ingest.backfillSymbols(['AAA'], { startTime, endTime, concurrency: 1, requestGapMs: 0 });
    assert.equal(summary.candlesSaved, 0);
    assert.equal(client.candleCalls, callsBefore);
    assert.equal(repository.candles(['AAA'], startTime, endTime).length, BARS_PER_DAY);
  } finally {
    database.close();
  }
});

test('扩展更早窗口只补齐缺口且不重复计数', async () => {
  const now = alignedNow();
  const { database, repository, ingest } = setup(now);
  try {
    const endTime = now;
    await ingest.backfillSymbols(['AAA'], { startTime: endTime - 12 * HOUR, endTime, concurrency: 1, requestGapMs: 0 });
    const summary = await ingest.backfillSymbols(['AAA'], { startTime: endTime - 48 * HOUR, endTime, concurrency: 1, requestGapMs: 0 });
    assert.equal(summary.candlesSaved, 48 * BARS_PER_HOUR);
    assert.equal(repository.candles(['AAA'], endTime - 48 * HOUR, endTime).length, 48 * BARS_PER_HOUR);
  } finally {
    database.close();
  }
});

test('最新 5m 数据足够新时，不因市场较晚上市而重复回补历史窗口', async () => {
  const now = alignedNow();
  const { database, repository, client, ingest } = setup(now);
  try {
    const endTime = now;
    const startTime = endTime - 210 * 24 * HOUR;
    repository.saveCandles([{
      symbol: 'NEW', timestamp: endTime - BAR, closeTimestamp: endTime - 1,
      open: 100, high: 101, low: 99, close: 100, volume: 1, estimatedNotionalVolume: 100,
    }]);
    repository.saveFunding([{ symbol: 'NEW', timestamp: endTime - HOUR, fundingRate: 0.0001 }]);
    const summary = await ingest.backfillSymbols(['NEW'], { startTime, endTime, concurrency: 1, requestGapMs: 0, minimumBars: BARS_PER_DAY, ignorePreListingHistory: true });
    assert.equal(summary.failed, 0);
    assert.equal(summary.candlesSaved, 0);
    assert.equal(summary.fundingSaved, 0);
    assert.equal(client.candleCalls, 0);
    assert.equal(client.fundingCalls, 0);
  } finally {
    database.close();
  }
});
