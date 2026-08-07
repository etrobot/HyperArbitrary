import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  MarketRankingItem,
  MarketRankingSnapshot,
  PairResearchResult,
  PaperTradingConfig,
} from '../shared/types.js';
import { evaluateShockSignal, resolveMaxHoldBars } from '../backend/src/backtest/signals/leadLag.js';
import { buildBacktestContext, getBacktestPairFeatures, trendProfileFromContext } from '../backend/src/backtest/context.js';
import { DatabaseClient } from '../backend/src/db/client.js';
import { PaperRepository } from '../backend/src/repositories/paper.js';
import { MarketHistoryRepository } from '../backend/src/services/klineIngest.js';
import {
  PaperTradingService,
  type PaperResearchProvider,
} from '../backend/src/services/paperTrading.js';
import { BAR_MS, BARS_PER_HOUR, HOUR_MS, SIGNAL_MIN_VOLATILITY_SAMPLES } from '../shared/constants.js';

const BAR = BAR_MS;
const HOUR = HOUR_MS;
const BARS = 15 * BARS_PER_HOUR;

/** 整点也是合法的 5m 边界，并便于验证按整小时结算的 funding。 */
function alignedNow(): number {
  return Math.floor(Date.now() / HOUR) * HOUR;
}

function rankingItem(symbol: string, markPx: number, rank: number, spreadBps: number): MarketRankingItem {
  const half = (markPx * spreadBps) / 10_000 / 2;
  return {
    symbol,
    marketType: 'native',
    dex: null,
    displaySymbol: symbol,
    szDecimals: 4,
    maxLeverage: 20,
    marginTableId: 1,
    isDelisted: false,
    onlyIsolated: false,
    markPx,
    midPx: markPx,
    oraclePx: markPx,
    prevDayPx: markPx,
    funding: 0,
    premium: 0,
    openInterest: 1_000,
    dayNtlVlm: 1e9,
    dayBaseVlm: 1e7,
    impactBidPx: markPx - half,
    impactAskPx: markPx + half,
    rank,
    spreadBps,
  };
}

/** 可变的行情来源：测试可以直接改价，或把合约整个移出快照模拟掉出 Top 50。 */
class FakeMarket {
  prices = new Map<string, number>();
  spreadBps = 2;

  constructor(entries: Array<[string, number]>) {
    for (const [symbol, price] of entries) this.prices.set(symbol, price);
  }

  async rankings(): Promise<MarketRankingSnapshot> {
    const rankings = [...this.prices.entries()].map(([symbol, price], index) =>
      rankingItem(symbol, price, index + 1, this.spreadBps));
    return {
      id: 'fake-snapshot',
      capturedAt: new Date().toISOString(),
      universeCount: rankings.length,
      eligibleCount: rankings.length,
      rankings,
    };
  }
}

class FakeResearch implements PaperResearchProvider {
  constructor(public pairs: PairResearchResult[]) {}
  async tradablePairs(): Promise<{ pairs: PairResearchResult[]; generatedAt: string | null }> {
    return { pairs: this.pairs, generatedAt: '2026-01-01T00:00:00.000Z' };
  }
}

function pairResult(leader: string, follower: string, relationSign: 1 | -1 = 1): PairResearchResult {
  return {
    pairId: `${leader}->${follower}:1`,
    leader,
    follower,
    lagBars: 1,
    relationSign,
    synchronousCorrelation: 0.1,
    laggedCorrelation: 0.8,
    lagEdge: 0.7,
    directionalAccuracy: 0.7,
    shapeSimilarity: 0.8,
    trainLagEdge: 0.7,
    validationLagEdge: 0.6,
    validationDirectionalAccuracy: 0.65,
    pValue: 0.01,
    fdrQValue: 0.05,
    hypothesisCount: 100,
    permutationCount: 200,
    score: 80,
    returnBasis: 'raw',
    startTimestamp: 0,
    endTimestamp: 0,
  };
}

/**
 * 写入 `bars` 根已收盘 5m K 线，最后一根正好是 `barTimestamp - BAR`。
 * 历史部分做 ±0.1% 的锯齿以产生非零波动率，`shockPct` 施加在最后一根上。
 */
function seedCandles(
  history: MarketHistoryRepository,
  symbol: string,
  basePrice: number,
  barTimestamp: number,
  options: { bars?: number; shockPct?: number; trend?: 'up' | 'down' | 'flat'; volume?: number } = {},
): void {
  const bars = options.bars ?? BARS;
  const shockPct = options.shockPct ?? 0;
  const closes: number[] = [];
  for (let index = 0; index < bars; index += 1) {
    const oscillation = index % 2 === 0 ? 0.0005 : -0.0005;
    const commonMove = options.trend === 'up'
      ? 0.001 + oscillation
      : options.trend === 'down'
        ? -0.001 + oscillation
        : (options.trend === 'flat' ? oscillation : (index % 2 === 0 ? 0.001 : -0.001));
    // Keep the follower close to, but not exactly proportional to, the leader
    // so sigma-based spread thresholds remain finite in the trading fixtures.
    const followerNoise = symbol === 'ETH' ? ((index % 3) - 1) * 0.0004 : 0;
    closes.push(basePrice * (1 + commonMove + followerNoise));
  }
  if (shockPct !== 0) closes[bars - 1] = closes[bars - 2]! * (1 + shockPct);

  history.saveCandles(closes.map((close, index) => {
    const timestamp = barTimestamp - (bars - index) * BAR;
    const open = index === 0 ? close : closes[index - 1]!;
    return {
      symbol,
      timestamp,
      closeTimestamp: timestamp + BAR - 1,
      open,
      high: Math.max(open, close),
      low: Math.min(open, close),
      close,
      volume: options.volume ?? 1_000,
      estimatedNotionalVolume: close * (options.volume ?? 1_000),
    };
  }));
}

interface Harness {
  database: DatabaseClient;
  repository: PaperRepository;
  history: MarketHistoryRepository;
  market: FakeMarket;
  research: FakeResearch;
  service: PaperTradingService;
}

function setup(options: { config?: Partial<PaperTradingConfig>; relationSign?: 1 | -1 } = {}): Harness {
  const database = new DatabaseClient(':memory:');
  const repository = new PaperRepository(database);
  const history = new MarketHistoryRepository(database);
  const market = new FakeMarket([['BTC', 100], ['ETH', 50]]);
  const research = new FakeResearch([pairResult('BTC', 'ETH', options.relationSign ?? 1)]);
  const service = new PaperTradingService({
    database,
    repository,
    history,
    marketData: market,
    research,
  });
  service.createOrResetAccount({ initialCapital: 100_000, config: { costFloorMultiple: 1, ...options.config } });
  return { database, repository, history, market, research, service };
}

// ---------------------------------------------------------------------------

test('冲击触发后按 beta 中性开出双腿仓位，两腿手续费与滑点都计入', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });

    const result = await harness.service.evaluate({ now: barTimestamp });
    assert.equal(result.status, 'evaluated');
    assert.equal(result.opened.length, 1, JSON.stringify(result.skipped));

    const trade = result.opened[0]!;
    assert.equal(trade.side, 'long_follower');
    // relationSign > 0：做多 follower、做空 leader
    assert.equal(trade.followerLeg.direction, 1);
    assert.equal(trade.leaderLeg.direction, -1);
    assert.ok(trade.fees > 0);
    // 买腿用 impactAsk、卖腿用 impactBid，两侧都产生滑点
    assert.ok(trade.slippage > 0);

    const positions = harness.repository.openPositions(harness.service.account()!.id);
    assert.equal(positions.length, 1);
    const position = positions[0]!;
    // 目标名义 = 权益 * positionPct，取整后略小
    assert.ok(position.notional > 19_900 && position.notional <= 20_000);
    assert.equal(position.maxHoldBars, resolveMaxHoldBars(1, null));
    assert.ok(position.takeProfitPct > 0);
    assert.ok(position.stopLossPct > position.takeProfitPct);
    const context = buildBacktestContext({
      series: ['BTC', 'ETH'].map((symbol) => ({
        symbol,
        bars: harness.history.candles([symbol], barTimestamp - BARS * BAR, barTimestamp),
      })),
      dataCutoff: barTimestamp,
    });
    const features = getBacktestPairFeatures(context, pairResult('BTC', 'ETH'))!;
    const config = harness.service.account()!.config;
    const scale = Math.sqrt(position.maxHoldBars);
    assert.ok(Math.abs(position.takeProfitPct - config.takeProfitSigmaMult * features.sigmaSpread * scale) < 1e-12);
    assert.ok(Math.abs(position.stopLossPct - config.stopLossSigmaMult * features.sigmaSpread * scale) < 1e-12);

    const account = harness.service.account()!;
    const expectedCash = 100_000 - position.margin - position.entryFee;
    assert.ok(Math.abs(account.cash - expectedCash) < 1e-6);
    assert.ok(Math.abs(account.feesPaid - position.entryFee) < 1e-9);
  } finally {
    harness.database.close();
  }
});

test('trendFilter 统一应用于 Paper 建仓：趋势明确时放行、未知趋势时拒绝', async () => {
  const barTimestamp = alignedNow();
  const allowed = setup({ config: { trendFilter: 'trend_aligned', lookbackBars: 720 } });
  const rejected = setup({ config: { trendFilter: 'trend_aligned', lookbackBars: 720 } });
  try {
    for (const harness of [allowed, rejected]) {
      seedCandles(harness.history, 'BTC', 100, barTimestamp, { bars: 800, shockPct: harness === allowed ? 0.03 : -0.03, trend: harness === allowed ? 'up' : 'down' });
      seedCandles(harness.history, 'ETH', 50, barTimestamp, { bars: 800, shockPct: harness === allowed ? 0.03 : -0.03, trend: harness === allowed ? 'up' : 'down' });
    }
    const opened = await allowed.service.evaluate({ now: barTimestamp });
    const allowedContext = buildBacktestContext({
      series: ['BTC', 'ETH'].map((symbol) => ({ symbol, bars: allowed.history.candles([symbol], barTimestamp - 800 * BAR, barTimestamp) })),
      dataCutoff: barTimestamp,
    });
    const allowedProfile = trendProfileFromContext(allowedContext, 'ETH', allowedContext.timestamps.length - 1);
    assert.equal(opened.opened.length, 1, JSON.stringify({ skipped: opened.skipped, profile: allowedProfile }));
    const skipped = await rejected.service.evaluate({ now: barTimestamp });
    const rejectedContext = buildBacktestContext({
      series: ['BTC', 'ETH'].map((symbol) => ({ symbol, bars: rejected.history.candles([symbol], barTimestamp - 800 * BAR, barTimestamp) })),
      dataCutoff: barTimestamp,
    });
    const rejectedProfile = trendProfileFromContext(rejectedContext, 'ETH', rejectedContext.timestamps.length - 1);
    assert.equal(skipped.opened.length, 0, JSON.stringify({ skipped: skipped.skipped, profile: rejectedProfile }));
    assert.ok(skipped.skipped.some((item) => item.reason === 'trend_filter'), JSON.stringify(skipped.skipped));
  } finally {
    allowed.database.close();
    rejected.database.close();
  }
});

test('同一 bar 重复执行不产生第二笔订单（幂等）', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });

    const first = await harness.service.evaluate({ now: barTimestamp });
    assert.equal(first.status, 'evaluated');
    const accountId = harness.service.account()!.id;
    const ordersAfterFirst = harness.repository.orders(accountId).length;

    const second = await harness.service.evaluate({ now: barTimestamp + BAR / 2 });
    assert.equal(second.status, 'duplicate');
    assert.equal(second.opened.length, 0);
    assert.equal(harness.repository.orders(accountId).length, ordersAfterFirst);
    assert.equal(harness.repository.openPositions(accountId).length, 1);
  } finally {
    harness.database.close();
  }
});

test('唯一约束本身阻止同一 bar 同一配对的第二笔订单', async () => {
  const harness = setup();
  try {
    const accountId = harness.service.account()!.id;
    const order = {
      accountId,
      barTimestamp: alignedNow(),
      pairKey: 'BTC->ETH:1',
      leader: 'BTC',
      follower: 'ETH',
      intent: 'open' as const,
      side: 'long_follower' as const,
      status: 'filled' as const,
    };
    harness.repository.insertOrder(order);
    assert.throws(() => harness.repository.insertOrder(order), /UNIQUE|constraint/i);
  } finally {
    harness.database.close();
  }
});

test('funding 按小时逐笔结算，缺数据的小时不推进水位也不回填', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    await harness.service.evaluate({ now: barTimestamp });

    const accountId = harness.service.account()!.id;
    const opened = harness.repository.openPositions(accountId)[0]!;
    assert.equal(opened.fundingSettledThrough, barTimestamp);
    assert.equal(opened.fundingAccrued, 0);

    // 下一小时没有 funding 数据：水位不前进，也不产生任何计提。
    seedCandles(harness.history, 'BTC', 100, barTimestamp + HOUR);
    seedCandles(harness.history, 'ETH', 50, barTimestamp + HOUR);
    await harness.service.evaluate({ now: barTimestamp + HOUR });
    const stillEmpty = harness.repository.openPositions(accountId)[0]!;
    assert.equal(stillEmpty.fundingAccrued, 0);
    assert.equal(stillEmpty.fundingSettledThrough, barTimestamp);

    // 数据补齐后下一次评估自然补上。空头腿收取正 funding、多头腿支付。
    harness.history.saveFunding([
      { symbol: 'BTC', timestamp: barTimestamp + HOUR, fundingRate: 0.0001 },
      { symbol: 'ETH', timestamp: barTimestamp + HOUR, fundingRate: 0.0002 },
    ]);
    seedCandles(harness.history, 'BTC', 100, barTimestamp + 2 * HOUR);
    seedCandles(harness.history, 'ETH', 50, barTimestamp + 2 * HOUR);
    const result = await harness.service.evaluate({ now: barTimestamp + 2 * HOUR });

    const settled = harness.repository.openPositions(accountId)[0]!;
    const expected = -(opened.leaderLeg.notional * opened.leaderLeg.direction * 0.0001)
      - opened.followerLeg.notional * opened.followerLeg.direction * 0.0002;
    assert.ok(Math.abs(settled.fundingAccrued - expected) < 1e-9);
    assert.ok(Math.abs(result.fundingSettled - expected) < 1e-9);
    assert.equal(result.fundingMissingRate, 0.5);
    assert.equal(settled.fundingSettledThrough, barTimestamp + HOUR);
  } finally {
    harness.database.close();
  }
});

test('十二根 5m bar 内 funding 只在 UTC 整点结算一次', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    await harness.service.evaluate({ now: barTimestamp });
    const accountId = harness.service.account()!.id;
    const opened = harness.repository.openPositions(accountId)[0]!;
    harness.history.saveFunding([
      { symbol: 'BTC', timestamp: barTimestamp + HOUR, fundingRate: 0.0001 },
      { symbol: 'ETH', timestamp: barTimestamp + HOUR, fundingRate: 0.0002 },
    ]);

    for (let bar = 1; bar < BARS_PER_HOUR; bar += 1) {
      seedCandles(harness.history, 'BTC', 100, barTimestamp + bar * BAR);
      seedCandles(harness.history, 'ETH', 50, barTimestamp + bar * BAR);
      const interim = await harness.service.evaluate({ now: barTimestamp + bar * BAR });
      assert.equal(interim.fundingSettled, 0);
      assert.equal(harness.repository.openPositions(accountId)[0]?.fundingSettledThrough, barTimestamp);
    }

    seedCandles(harness.history, 'BTC', 100, barTimestamp + HOUR);
    seedCandles(harness.history, 'ETH', 50, barTimestamp + HOUR);
    const hourly = await harness.service.evaluate({ now: barTimestamp + HOUR });
    const expected = -(opened.leaderLeg.notional * opened.leaderLeg.direction * 0.0001)
      - opened.followerLeg.notional * opened.followerLeg.direction * 0.0002;
    assert.ok(Math.abs(hourly.fundingSettled - expected) < 1e-9);

    seedCandles(harness.history, 'BTC', 100, barTimestamp + HOUR + BAR);
    seedCandles(harness.history, 'ETH', 50, barTimestamp + HOUR + BAR);
    const nextBar = await harness.service.evaluate({ now: barTimestamp + HOUR + BAR });
    assert.equal(nextBar.fundingSettled, 0);
    assert.ok(Math.abs((harness.repository.openPositions(accountId)[0]?.fundingAccrued ?? 0) - expected) < 1e-9);
  } finally {
    harness.database.close();
  }
});

test('有利价差达到止盈阈值时平仓并结算现金', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    await harness.service.evaluate({ now: barTimestamp });

    // 做多 ETH、做空 BTC：ETH 上涨 5% 且 BTC 下跌 5% 时价差大幅盈利。
    harness.market.prices.set('ETH', 52.5);
    harness.market.prices.set('BTC', 95);
    seedCandles(harness.history, 'BTC', 95, barTimestamp + BAR);
    seedCandles(harness.history, 'ETH', 52.5, barTimestamp + BAR);

    const result = await harness.service.evaluate({ now: barTimestamp + BAR });
    assert.equal(result.closed.length, 1);
    const trade = result.closed[0]!;
    assert.equal(trade.exitReason, 'take_profit');
    assert.ok(trade.pnl > 0);

    const accountId = harness.service.account()!.id;
    assert.equal(harness.repository.openPositions(accountId).length, 0);
    const account = harness.service.account()!;
    assert.ok(Math.abs(account.realizedPnl - trade.pnl) < 1e-9);
    // 平仓后现金重新覆盖全部权益，且已扣两次手续费。
    assert.ok(account.cash > 100_000);
    assert.ok(account.feesPaid > 0);
  } finally {
    harness.database.close();
  }
});

test('不利价差触发止损平仓', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    await harness.service.evaluate({ now: barTimestamp });

    harness.market.prices.set('ETH', 47.5);
    harness.market.prices.set('BTC', 105);
    seedCandles(harness.history, 'BTC', 105, barTimestamp + BAR);
    seedCandles(harness.history, 'ETH', 47.5, barTimestamp + BAR);

    const result = await harness.service.evaluate({ now: barTimestamp + BAR });
    assert.equal(result.closed.length, 1);
    assert.equal(result.closed[0]!.exitReason, 'stop_loss');
    assert.ok(result.closed[0]!.pnl < 0);
  } finally {
    harness.database.close();
  }
});

test('超时窗口按实际 4–24 小时换算成 5m bars 平仓', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    await harness.service.evaluate({ now: barTimestamp });

    const maxHold = resolveMaxHoldBars(1, null);
    assert.equal(maxHold, 4 * BARS_PER_HOUR);

    let closed = 0;
    for (let bar = 1; bar <= maxHold; bar += 1) {
      seedCandles(harness.history, 'BTC', 100, barTimestamp + bar * BAR);
      seedCandles(harness.history, 'ETH', 50, barTimestamp + bar * BAR);
      const result = await harness.service.evaluate({ now: barTimestamp + bar * BAR });
      closed += result.closed.length;
      if (bar < maxHold) assert.equal(result.closed.length, 0, `第 ${bar} 根 5m bar 不应平仓`);
    }
    assert.equal(closed, 1);
    assert.equal(harness.repository.trades(harness.service.account()!.id)
      .find((trade) => trade.action === 'close')?.exitReason, 'timeout');
  } finally {
    harness.database.close();
  }
});

test('权益跌破维持保证金时全部强平，且强平后不再开仓', async () => {
  const barTimestamp = alignedNow();
  // 维持保证金要求 6 倍：开出一个 20% 仓位后 equity / margin ≈ 5，下一根 bar 触发强平。
  const harness = setup({ config: { maintenanceMarginRatio: 6 } });
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    const opened = await harness.service.evaluate({ now: barTimestamp });
    assert.equal(opened.opened.length, 1);

    seedCandles(harness.history, 'BTC', 100, barTimestamp + BAR, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp + BAR, { shockPct: 0.03 });
    const result = await harness.service.evaluate({ now: barTimestamp + BAR });

    assert.equal(result.liquidated, true);
    assert.equal(result.closed.length, 1);
    assert.equal(result.closed[0]!.exitReason, 'liquidation');
    assert.equal(harness.service.account()!.status, 'liquidated');

    // 强平后即使有信号也只记录跳过原因，不再开仓。
    seedCandles(harness.history, 'BTC', 100, barTimestamp + 2 * BAR, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp + 2 * BAR, { shockPct: 0.03 });
    const after = await harness.service.evaluate({ now: barTimestamp + 2 * BAR });
    assert.equal(after.opened.length, 0);
    assert.equal(after.skipped[0]?.reason, 'account_liquidated');
  } finally {
    harness.database.close();
  }
});

test('服务重启后账户与开放持仓从 SQLite 恢复', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    await harness.service.evaluate({ now: barTimestamp });

    // 新建一整套服务对象（模拟进程重启），只共享同一个数据库文件。
    const restarted = new PaperTradingService({
      database: harness.database,
      repository: new PaperRepository(harness.database),
      history: new MarketHistoryRepository(harness.database),
      marketData: harness.market,
      research: harness.research,
    });
    const account = restarted.account();
    assert.ok(account);
    assert.equal(account!.id, harness.service.account()!.id);

    const snapshot = await restarted.snapshot(false);
    assert.equal(snapshot.positions.length, 1);
    assert.equal(snapshot.positions[0]!.pairKey, 'BTC->ETH:1');
    assert.ok(snapshot.metrics!.marginUsed > 0);
  } finally {
    harness.database.close();
  }
});

test('配对掉出研究池不触发强制平仓', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    await harness.service.evaluate({ now: barTimestamp });
    const accountId = harness.service.account()!.id;

    // 研究池换血：两个合约都掉出 Top 50，可交易集合也清空。
    harness.market.prices.delete('BTC');
    harness.market.prices.delete('ETH');
    harness.market.prices.set('SOL', 200);
    harness.research.pairs = [];
    seedCandles(harness.history, 'BTC', 100, barTimestamp + BAR);
    seedCandles(harness.history, 'ETH', 50, barTimestamp + BAR);

    const result = await harness.service.evaluate({ now: barTimestamp + BAR });
    assert.equal(result.closed.length, 0);
    assert.equal(result.liquidated, false);
    assert.equal(harness.repository.openPositions(accountId).length, 1);
  } finally {
    harness.database.close();
  }
});

test('信号只读已收盘 bar，正在形成的 bar 不产生开仓', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    // 已收盘部分没有冲击，只有正在形成的那根 bar 有大幅波动。
    seedCandles(harness.history, 'BTC', 100, barTimestamp);
    seedCandles(harness.history, 'ETH', 50, barTimestamp);
    harness.history.saveCandles([{
      symbol: 'BTC',
      timestamp: barTimestamp,
      closeTimestamp: barTimestamp + BAR - 1,
      open: 100,
      high: 130,
      low: 100,
      close: 130,
      volume: 1_000,
      estimatedNotionalVolume: 130_000,
    }]);

    const result = await harness.service.evaluate({ now: barTimestamp + 2 * 60 * 1000 });
    assert.equal(result.opened.length, 0);
    assert.equal(result.skipped[0]?.reason, 'no_signal');
  } finally {
    harness.database.close();
  }
});

test('陈旧历史不会被当作新冲击', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    // 最后一根已收盘 bar 落在 3 小时前，不能当作上一个小时的冲击。
    seedCandles(harness.history, 'BTC', 100, barTimestamp - 3 * HOUR, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp - 3 * HOUR, { shockPct: 0.03 });
    const result = await harness.service.evaluate({ now: barTimestamp });
    assert.equal(result.opened.length, 0);
    assert.equal(result.skipped[0]?.reason, 'insufficient_history');
  } finally {
    harness.database.close();
  }
});

test('impact 价差过宽时被成本地板挡住', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    // takeProfit 3% 必须至少是往返成本的 3 倍；400bp 的两腿价差远超该门槛。
    harness.market.spreadBps = 400;
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    const result = await harness.service.evaluate({ now: barTimestamp });
    assert.equal(result.opened.length, 0);
    assert.equal(result.skipped[0]?.reason, 'cost_floor');
  } finally {
    harness.database.close();
  }
});

test('单标的净敞口超过权益上限时跳过', async () => {
  const barTimestamp = alignedNow();
  // 每腿约 1 万、权益 10 万，把上限压到 5% 即 5000，必然超限。
  const harness = setup({ config: { maxSymbolExposurePct: 0.05 } });
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    const result = await harness.service.evaluate({ now: barTimestamp });
    assert.equal(result.opened.length, 0);
    assert.equal(result.skipped[0]?.reason, 'symbol_exposure');
  } finally {
    harness.database.close();
  }
});

test('反向关系做空 follower、做多 leader', async () => {
  const barTimestamp = alignedNow();
  const harness = setup({ relationSign: -1 });
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    const result = await harness.service.evaluate({ now: barTimestamp });
    assert.equal(result.opened.length, 1);
    assert.equal(result.opened[0]!.side, 'short_follower');
    assert.equal(result.opened[0]!.followerLeg.direction, -1);
    assert.equal(result.opened[0]!.leaderLeg.direction, 1);
  } finally {
    harness.database.close();
  }
});

test('手动平仓记为 manual 并释放保证金', async () => {
  const barTimestamp = alignedNow();
  const harness = setup();
  try {
    seedCandles(harness.history, 'BTC', 100, barTimestamp, { shockPct: 0.03 });
    seedCandles(harness.history, 'ETH', 50, barTimestamp, { shockPct: 0.03 });
    await harness.service.evaluate({ now: barTimestamp });

    const trade = await harness.service.closePairPosition('BTC->ETH:1', { now: barTimestamp + BAR });
    assert.ok(trade);
    assert.equal(trade!.exitReason, 'manual');
    assert.equal(harness.repository.openPositions(harness.service.account()!.id).length, 0);
    assert.equal(await harness.service.closePairPosition('BTC->ETH:1'), null);
  } finally {
    harness.database.close();
  }
});

test('没有账户时评估不产生任何状态', async () => {
  const database = new DatabaseClient(':memory:');
  try {
    const service = new PaperTradingService({
      database,
      repository: new PaperRepository(database),
      history: new MarketHistoryRepository(database),
      marketData: new FakeMarket([['BTC', 100]]),
      research: new FakeResearch([]),
    });
    const result = await service.evaluate();
    assert.equal(result.status, 'no_account');
    assert.equal(result.opened.length, 0);
    assert.equal(service.account(), null);
  } finally {
    database.close();
  }
});

// ---------------------------------------------------------------------------
// 共享信号模块：回测引擎与模拟交易调用的是同一份实现
// ---------------------------------------------------------------------------

test('冲击信号在样本不足或零波动时不触发', () => {
  const flat = Array.from({ length: 30 }, () => 0);
  assert.equal(evaluateShockSignal({
    leaderReturns: flat,
    index: flat.length - 1,
    signalZ: 2,
    relationSign: 1,
  }).triggered, false);

  const short = [0.001, -0.001, 0.05];
  assert.equal(evaluateShockSignal({
    leaderReturns: short,
    index: short.length - 1,
    signalZ: 2,
    relationSign: 1,
  }).triggered, false, '样本少于最低要求时不产生信号');
});

test('冲击信号按 z 门槛触发，且波动率只用判定点之前的样本', () => {
  const returns: number[] = Array.from({ length: SIGNAL_MIN_VOLATILITY_SAMPLES + 12 }, (_, index) => (index % 2 === 0 ? 0.001 : -0.001));
  returns.push(0.01);
  const signal = evaluateShockSignal({
    leaderReturns: returns,
    index: returns.length - 1,
    signalZ: 2,
    relationSign: 1,
  });
  assert.equal(signal.triggered, true);
  assert.ok(signal.z !== null && signal.z > 2);
  assert.equal(signal.side, 'long_follower');

  // 把判定点之后追加一个更大的冲击不会改变原判定。
  const extended = [...returns, 0.5];
  const unchanged = evaluateShockSignal({
    leaderReturns: extended,
    index: returns.length - 1,
    signalZ: 2,
    relationSign: 1,
  });
  assert.equal(unchanged.z, signal.z);
});
