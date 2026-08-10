import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DatabaseClient } from '../backend/src/db/client.js';
import type { HyperliquidClient } from '../backend/src/services/hyperliquid.js';
import {
  HistoryIngestService,
  MarketHistoryRepository,
} from '../backend/src/services/klineIngest.js';
import {
  BAR_MS,
  BARS_PER_DAY,
  BARS_PER_HOUR,
  DAY_MS,
  HOUR_MS,
  HYPERLIQUID_CANDLE_HISTORY_BARS,
  HYPERLIQUID_DAILY_CANDLE_INTERVAL,
} from '../shared/constants.js';

const BAR = BAR_MS;
const HOUR = HOUR_MS;

function candleRow(timestamp: number, duration = BAR): Record<string, string> {
  return {
    t: String(timestamp),
    T: String(timestamp + duration - 1),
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
  dailyCandleCalls = 0;
  fundingCalls = 0;
  dailyAvailableFrom = new Map<string, number>();

  constructor(now: number) {
    this.now = now;
  }

  async candleSnapshot(symbol: string, startTime: number, endTime: number, interval = '5m'): Promise<unknown[]> {
    const daily = interval === HYPERLIQUID_DAILY_CANDLE_INTERVAL;
    if (daily) this.dailyCandleCalls += 1;
    else this.candleCalls += 1;
    const step = daily ? DAY_MS : BAR;
    const rows: unknown[] = [];
    for (let timestamp = startTime; timestamp < endTime; timestamp += step) {
      if (timestamp >= this.now) break;
      if (daily && timestamp < (this.dailyAvailableFrom.get(symbol) ?? 0)) continue;
      rows.push(candleRow(timestamp, step));
    }
    return daily ? rows : rows.slice(-HYPERLIQUID_CANDLE_HISTORY_BARS);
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

test('1d K 线独立回补、落表且重复执行幂等', async () => {
  const now = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const { database, repository, client, ingest } = setup(now);
  try {
    const startTime = now - 3 * DAY_MS;
    const options = {
      startTime,
      endTime: now,
      concurrency: 1,
      requestGapMs: 0,
      includeCandles: false,
      includeDailyCandles: true,
      includeFunding: false,
    };
    const first = await ingest.backfillSymbols(['AAA'], options);
    assert.equal(first.candlesSaved, 0);
    assert.equal(first.dailyCandlesSaved, 3);
    assert.equal(first.fundingSaved, 0);
    assert.equal(client.candleCalls, 0);
    assert.equal(client.dailyCandleCalls, 1);
    assert.equal(repository.candles(['AAA'], startTime, now).length, 0);
    assert.equal(repository.dailyCandles(['AAA'], startTime, now).length, 3);

    const second = await ingest.backfillSymbols(['AAA'], options);
    assert.equal(second.dailyCandlesSaved, 0);
    assert.equal(second.results[0]?.fetched, false);
    assert.equal(client.dailyCandleCalls, 1);
  } finally {
    database.close();
  }
});

test('日 K exclusive end 对齐当前 UTC 日时，重复联合准备可跳过已覆盖市场', async () => {
  // 模拟联合优化：end = 今天 00:00（已收盘日边界），墙钟在日中也不应要求「今天」日 K。
  const dayStart = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const wallNow = dayStart + 14 * HOUR;
  const { database, repository, client, ingest } = setup(wallNow);
  try {
    const startTime = dayStart - 7 * DAY_MS;
    const options = {
      startTime,
      endTime: dayStart,
      concurrency: 1,
      requestGapMs: 0,
      includeCandles: false,
      includeDailyCandles: true,
      includeFunding: false,
    };
    const first = await ingest.backfillSymbols(['AAA'], options);
    assert.equal(first.dailyCandlesSaved, 7);
    assert.equal(client.dailyCandleCalls, 1);
    const second = await ingest.backfillSymbols(['AAA'], options);
    assert.equal(second.dailyCandlesSaved, 0);
    assert.equal(second.results[0]?.fetched, false);
    assert.equal(client.dailyCandleCalls, 1);
    assert.equal(repository.latestDailyCandleTimestamp('AAA'), dayStart - DAY_MS);
  } finally {
    database.close();
  }
});

test('新上市或已下架市场的空白日 K 区间会持久化，重复任务不再请求同一窗口', async () => {
  const dayStart = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const { database, repository, client, ingest } = setup(dayStart);
  try {
    const startTime = dayStart - 17 * DAY_MS;
    const options = {
      startTime,
      endTime: dayStart,
      concurrency: 1,
      requestGapMs: 0,
      includeCandles: false,
      includeDailyCandles: true,
      includeFunding: false,
    };
    client.dailyAvailableFrom.set('NEW', dayStart - 3 * DAY_MS);
    client.dailyAvailableFrom.set('DELISTED', dayStart);

    const first = await ingest.backfillSymbols(['NEW', 'DELISTED'], options);
    assert.equal(first.dailyCandlesSaved, 3);
    assert.equal(first.results.filter((row) => row.fetched).length, 2);
    assert.equal(client.dailyCandleCalls, 2);
    assert.equal(repository.countDailyCandles('NEW', startTime, dayStart), 3);
    assert.equal(repository.countDailyCandles('DELISTED', startTime, dayStart), 0);

    const second = await ingest.backfillSymbols(['NEW', 'DELISTED'], options);
    assert.equal(second.dailyCandlesSaved, 0);
    assert.ok(second.results.every((row) => row.fetched === false));
    assert.equal(client.dailyCandleCalls, 2);

    // 扩展到更早窗口后应只重新查询新覆盖范围，不能把负缓存当成永久上市时间。
    const expanded = await ingest.backfillSymbols(['NEW'], { ...options, startTime: startTime - DAY_MS });
    assert.equal(expanded.results[0]?.fetched, true);
    assert.equal(client.dailyCandleCalls, 3);
  } finally {
    database.close();
  }
});

test('5m tip 略旧时只从最新 bar 之后增量追，不从窗口起点重拉', async () => {
  const now = alignedNow();
  const { database, repository, client, ingest } = setup(now);
  try {
    const endTime = now;
    const startTime = endTime - 48 * HOUR;
    await ingest.backfillSymbols(['AAA'], { startTime, endTime, concurrency: 1, requestGapMs: 0, includeFunding: false });
    assert.equal(client.candleCalls, 1);
    // 删掉最末 3 根：bar 数仍 ≥ minimumBars，应只增量追 tip，而不是整窗 576 根重拉。
    database.db.prepare('DELETE FROM candles WHERE symbol = ? AND timestamp >= ?').run('AAA', endTime - 3 * BAR);
    const before = client.candleCalls;
    const summary = await ingest.backfillSymbols(['AAA'], {
      startTime,
      endTime,
      concurrency: 1,
      requestGapMs: 0,
      includeFunding: false,
      minimumBars: 288,
    });
    assert.equal(client.candleCalls, before + 1);
    assert.equal(summary.candlesSaved, 3);
    assert.equal(repository.countCandles('AAA', startTime, endTime), 48 * BARS_PER_HOUR);
  } finally {
    database.close();
  }
});

test('funding 写入时归一到 candle 的 UTC 小时桶', () => {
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

test('最新数据虽新但不足 minimumBars 时仍执行回补，不把本地最早记录猜成上市时间', async () => {
  const now = alignedNow();
  const { database, repository, client, ingest } = setup(now);
  try {
    const endTime = now;
    const startTime = endTime - 48 * HOUR;
    repository.saveCandles([{
      symbol: 'NEW', timestamp: endTime - BAR, closeTimestamp: endTime - 1,
      open: 100, high: 101, low: 99, close: 100, volume: 1, estimatedNotionalVolume: 100,
    }]);
    const summary = await ingest.backfillSymbols(['NEW'], { startTime, endTime, concurrency: 1, requestGapMs: 0, minimumBars: 2 * BARS_PER_DAY, includeFunding: false });
    assert.equal(summary.failed, 0);
    assert.equal(summary.candlesSaved, 2 * BARS_PER_DAY);
    assert.equal(summary.fundingSaved, 0);
    assert.equal(client.candleCalls, 1);
    assert.equal(client.fundingCalls, 0);
    assert.equal(repository.countCandles('NEW', startTime, endTime), 2 * BARS_PER_DAY);
  } finally {
    database.close();
  }
});

test('5m candleSnapshot 只使用官方最近 5000 根，不伪造向前分页', async () => {
  const now = alignedNow();
  const { database, repository, client, ingest } = setup(now);
  try {
    const endTime = now;
    const startTime = endTime - 30 * 24 * HOUR;
    const summary = await ingest.backfillSymbols(['LIMITED'], { startTime, endTime, concurrency: 1, requestGapMs: 0, includeFunding: false });
    assert.equal(summary.candlesSaved, HYPERLIQUID_CANDLE_HISTORY_BARS);
    assert.equal(client.candleCalls, 1);
    assert.equal(repository.countCandles('LIMITED', startTime, endTime), HYPERLIQUID_CANDLE_HISTORY_BARS);
  } finally {
    database.close();
  }
});
