import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DatabaseClient } from '../backend/src/db/client.js';
import type { HyperliquidClient } from '../backend/src/services/hyperliquid.js';
import {
  HistoryIngestService,
  MarketHistoryRepository,
} from '../backend/src/services/klineIngest.js';

const HOUR = 60 * 60 * 1000;

function candleRow(timestamp: number): Record<string, string> {
  return {
    t: String(timestamp),
    T: String(timestamp + HOUR - 1),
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
    for (let timestamp = startTime; timestamp < endTime; timestamp += HOUR) {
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
    const summary = await ingest.backfillSymbols(['AAA', 'BBB'], { startTime, endTime, concurrency: 2, requestGapMs: 0 });
    assert.equal(summary.requested, 2);
    assert.equal(summary.completed, 2);
    assert.equal(summary.failed, 0);
    assert.equal(summary.candlesSaved, 48);
    assert.equal(client.candleCalls, 2); // 两个合约各一次 candleSnapshot
    assert.equal(client.fundingCalls, 2); // 两个合约各一次 fundingHistory
    assert.equal(repository.candles(['AAA'], startTime, endTime).length, 24);
    assert.equal(repository.funding('BBB', startTime, endTime).length, 24);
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
    assert.equal(repository.candles(['AAA'], startTime, endTime).length, 24);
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
    assert.equal(summary.candlesSaved, 48);
    assert.equal(repository.candles(['AAA'], endTime - 48 * HOUR, endTime).length, 48);
  } finally {
    database.close();
  }
});
