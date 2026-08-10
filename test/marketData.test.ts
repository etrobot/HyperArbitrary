import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AssetContext, MarketMetadata } from '../shared/types.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { MarketRepository } from '../backend/src/repositories/markets.js';
import { buildTopVolumeRankings, impactSpreadBps } from '../backend/src/services/ranking.js';
import { parseCandle, parseFunding } from '../backend/src/services/klineIngest.js';

function market(symbol: string, overrides: Partial<MarketMetadata> = {}): MarketMetadata {
  return {
    symbol,
    szDecimals: 2,
    maxLeverage: 20,
    marginTableId: 1,
    isDelisted: false,
    onlyIsolated: false,
    ...overrides,
  };
}

function context(symbol: string, dayNtlVlm: number, spreadBps: number, overrides: Partial<AssetContext> = {}): AssetContext {
  const midPx = 100;
  const half = (midPx * spreadBps) / 10_000 / 2;
  return {
    symbol,
    markPx: midPx,
    midPx,
    oraclePx: midPx,
    prevDayPx: midPx,
    funding: 0.00001,
    premium: 0,
    openInterest: 1000,
    dayNtlVlm,
    dayBaseVlm: dayNtlVlm / midPx,
    impactBidPx: midPx - half,
    impactAskPx: midPx + half,
    ...overrides,
  };
}

test('解析 candleSnapshot 并派生估算名义成交额', () => {
  const row = parseCandle('BTC', { t: '1000', T: '899999', o: '10', h: '12', l: '9', c: '11', v: '100' });
  assert.equal(row?.timestamp, 1000);
  assert.ok(Math.abs((row?.estimatedNotionalVolume ?? 0) - 100 * (12 + 9 + 11) / 3) < 1e-9);
  assert.equal(parseCandle('BTC', { t: '1', T: '2', o: '0', h: '1', l: '1', c: '1', v: '1' }), null);
});

test('解析 fundingHistory 的 time/fundingRate 字段', () => {
  assert.deepEqual(parseFunding('ETH', { time: String(3_600_123), fundingRate: '0.0001' }), { symbol: 'ETH', timestamp: 3_600_000, fundingRate: 0.0001 });
});

test('impactSpreadBps 用 impactPxs 与中价计算价差', () => {
  const spread = impactSpreadBps(context('BTC', 1e9, 4));
  assert.ok(spread !== null);
  assert.ok(Math.abs(spread - 4) < 1e-9);
});

test('midPx 缺失时 impactSpreadBps 回退到 markPx', () => {
  const spread = impactSpreadBps(context('BTC', 1e9, 4, { midPx: null }));
  assert.ok(spread !== null);
  assert.ok(Math.abs(spread - 4) < 1e-9);
});

test('研究排行只按成交额降序取 Top 50，不被成交额、impact 或 only-isolated 门槛缩小', () => {
  const markets = Array.from({ length: 60 }, (_, index) => market(`M${index}`, { onlyIsolated: index === 0 }));
  const contexts = markets.map((item, index) => context(item.symbol, 60 - index, index === 0 ? 200 : 1));
  contexts[1] = context('M1', 59, 1, { impactBidPx: null, impactAskPx: null });
  const ranked = buildTopVolumeRankings({ markets, contexts, limit: 50 });
  assert.equal(ranked.length, 50);
  assert.equal(ranked[0]?.symbol, 'M0');
  assert.equal(ranked[0]?.spreadBps, 200);
  assert.equal(ranked[1]?.symbol, 'M1');
  assert.equal(ranked[1]?.spreadBps, null);
  assert.equal(ranked.at(-1)?.symbol, 'M49');
});

test('已下架和缺少上下文的市场被跳过且不造成下标错配', () => {
  const ranked = buildTopVolumeRankings({
    markets: [market('DEAD', { isDelisted: true }), market('MISSING'), market('OK')],
    contexts: [context('DEAD', 9e8, 1), null, context('OK', 5e7, 2)],
  });
  assert.deepEqual(ranked.map((item) => item.symbol), ['OK']);
});

test('limit 是上限，且可显式排除 only-isolated 市场', () => {
  const ranked = buildTopVolumeRankings({
    markets: [market('ISO', { onlyIsolated: true }), market('B'), market('A')],
    contexts: [context('ISO', 9e8, 1), context('B', 6e7, 1), context('A', 5e7, 1)],
    limit: 50,
    allowOnlyIsolated: false,
  });
  assert.deepEqual(ranked.map((item) => [item.symbol, item.rank]), [['B', 1], ['A', 2]]);
});

test('当前日 K 准备可排除已下架市场，历史模式仍保留全集', () => {
  const database = new DatabaseClient(':memory:');
  try {
    const insert = database.db.prepare(`
      INSERT INTO markets
        (symbol, market_type, sz_decimals, max_leverage, margin_table_id,
         is_delisted, only_isolated, updated_at)
      VALUES (?, 'perp', 2, 10, NULL, ?, 0, 1)
    `);
    insert.run('ACTIVE', 0);
    insert.run('DELISTED', 1);
    const repository = new MarketRepository(database);
    assert.deepEqual(repository.allKnownSymbols(), ['ACTIVE', 'DELISTED']);
    assert.deepEqual(repository.allKnownSymbols({ includeDelisted: false }), ['ACTIVE']);
  } finally {
    database.close();
  }
});
