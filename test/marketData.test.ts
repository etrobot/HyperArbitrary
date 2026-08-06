import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AssetContext, MarketMetadata } from '../shared/types.js';
import {
  buildTopVolumeRankings,
  buildVolumeRankings,
  impactSpreadBps,
} from '../backend/src/services/ranking.js';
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

function context(
  symbol: string,
  dayNtlVlm: number,
  spreadBps: number,
  overrides: Partial<AssetContext> = {},
): AssetContext {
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

const filters = { minDayNtlVlm: 10_000_000, maxSpreadBps: 8 };

test('解析 candleSnapshot 并派生估算名义成交额', () => {
  const row = parseCandle('BTC', { t: '1000', T: '3599999', o: '10', h: '12', l: '9', c: '11', v: '100' });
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

test('midPx 缺失时回退到 markPx', () => {
  const spread = impactSpreadBps(context('BTC', 1e9, 4, { midPx: null }));
  assert.ok(spread !== null);
  assert.ok(Math.abs(spread - 4) < 1e-9);
});

test('按成交额降序排名并从 1 开始编号', () => {
  const ranked = buildVolumeRankings({
    markets: [market('A'), market('B'), market('C')],
    contexts: [context('A', 2e7, 1), context('B', 9e7, 1), context('C', 5e7, 1)],
    filters,
  });
  assert.deepEqual(
    ranked.map((item) => [item.symbol, item.rank]),
    [
      ['B', 1],
      ['C', 2],
      ['A', 3],
    ],
  );
});

test('研究排行直接取成交额 Top 50，不受成交额和 impact 门槛缩小', () => {
  const markets = Array.from({ length: 60 }, (_, index) => market(`M${index}`, {
    onlyIsolated: index === 0,
  }));
  const contexts = markets.map((item, index) => context(item.symbol, 60 - index, index === 0 ? 200 : 1));
  const ranked = buildTopVolumeRankings({ markets, contexts, limit: 50 });
  assert.equal(ranked.length, 50);
  assert.equal(ranked[0]?.symbol, 'M0');
  assert.equal(ranked.at(-1)?.symbol, 'M49');
  assert.equal(ranked[0]?.spreadBps, 200);
});

test('成交额低于门槛的市场不入池，名次不是入池条件', () => {
  const ranked = buildVolumeRankings({
    markets: [market('BIG'), market('THIN')],
    contexts: [context('BIG', 5e8, 1), context('THIN', 960_000, 1)],
    filters,
  });
  assert.deepEqual(ranked.map((item) => item.symbol), ['BIG']);
});

test('impact 价差过宽的市场不入池', () => {
  const ranked = buildVolumeRankings({
    markets: [market('TIGHT'), market('WIDE')],
    contexts: [context('TIGHT', 5e7, 2), context('WIDE', 9e8, 80)],
    filters,
  });
  assert.deepEqual(ranked.map((item) => item.symbol), ['TIGHT']);
});

test('拿不到盘口时判定为不可执行，而不是当作零价差', () => {
  const ranked = buildVolumeRankings({
    markets: [market('NOBOOK')],
    contexts: [context('NOBOOK', 9e8, 1, { impactBidPx: null, impactAskPx: null })],
    filters,
  });
  assert.equal(ranked.length, 0);
});

test('已下架与仅逐仓市场默认排除', () => {
  const ranked = buildVolumeRankings({
    markets: [
      market('DEAD', { isDelisted: true }),
      market('ISO', { onlyIsolated: true }),
      market('OK'),
    ],
    contexts: [context('DEAD', 9e8, 1), context('ISO', 9e8, 1), context('OK', 5e7, 1)],
    filters,
  });
  assert.deepEqual(ranked.map((item) => item.symbol), ['OK']);
});

test('allowOnlyIsolated 可以显式放开仅逐仓市场', () => {
  const ranked = buildVolumeRankings({
    markets: [market('ISO', { onlyIsolated: true })],
    contexts: [context('ISO', 9e8, 1)],
    filters: { ...filters, allowOnlyIsolated: true },
  });
  assert.deepEqual(ranked.map((item) => item.symbol), ['ISO']);
});

test('limit 是上限，不足时不补齐', () => {
  const ranked = buildVolumeRankings({
    markets: [market('A'), market('B')],
    contexts: [context('A', 5e7, 1), context('B', 6e7, 1)],
    filters: { ...filters, limit: 50 },
  });
  assert.equal(ranked.length, 2);
});

test('缺少上下文的市场被跳过且不错位', () => {
  const ranked = buildVolumeRankings({
    markets: [market('A'), market('B')],
    contexts: [null, context('B', 5e7, 1)],
    filters,
  });
  assert.deepEqual(ranked.map((item) => item.symbol), ['B']);
});
