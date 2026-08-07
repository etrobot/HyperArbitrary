import { randomUUID } from 'node:crypto';

import type {
  PaperAccount,
  PaperEquityPoint,
  PaperLeg,
  PaperOrder,
  PaperOrderIntent,
  PaperPosition,
  PaperPositionSide,
  PaperSkipReason,
  PaperTrade,
  PaperTradingConfig,
} from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';

interface AccountRow {
  id: string;
  name: string;
  status: string;
  initial_capital: number;
  cash: number;
  realized_pnl: number;
  fees_paid: number;
  funding_paid: number;
  slippage_paid: number;
  config_json: string;
  created_at: number;
  updated_at: number;
  liquidated_at: number | null;
}

interface PositionRow {
  id: string;
  account_id: string;
  pair_key: string;
  leader: string;
  follower: string;
  lag_bars: number;
  side: string;
  leader_direction: number;
  follower_direction: number;
  leader_size: number;
  follower_size: number;
  leader_entry_px: number;
  follower_entry_px: number;
  leader_notional: number;
  follower_notional: number;
  notional: number;
  margin: number;
  entry_fee: number;
  entry_slippage: number;
  funding_accrued: number;
  funding_settled_through: number;
  take_profit_pct: number;
  stop_loss_pct: number;
  max_hold_bars: number;
  entry_bar_timestamp: number;
  opened_at: number;
}

interface OrderRow {
  id: string;
  account_id: string;
  bar_timestamp: number;
  pair_key: string;
  leader: string;
  follower: string;
  intent: string;
  side: string;
  status: string;
  skip_reason: string | null;
  signal_z: number | null;
  requested_notional: number;
  created_at: number;
}

interface TradeRow {
  id: string;
  account_id: string;
  order_id: string;
  position_id: string;
  pair_key: string;
  bar_timestamp: number;
  action: string;
  side: string;
  exit_reason: string | null;
  leader: string;
  follower: string;
  leader_direction: number;
  follower_direction: number;
  leader_size: number;
  follower_size: number;
  leader_px: number;
  follower_px: number;
  leader_notional: number;
  follower_notional: number;
  notional: number;
  fees: number;
  slippage: number;
  funding: number;
  pnl: number;
  return_pct: number;
  created_at: number;
}

interface EquityRow {
  bar_timestamp: number;
  cash: number;
  equity: number;
  unrealized_pnl: number;
  margin_used: number;
  gross_notional: number;
  open_positions: number;
}

function direction(value: number): 1 | -1 {
  return value < 0 ? -1 : 1;
}

function toAccount(row: AccountRow): PaperAccount {
  return {
    id: row.id,
    name: row.name,
    status: row.status === 'liquidated' ? 'liquidated' : 'active',
    initialCapital: row.initial_capital,
    cash: row.cash,
    realizedPnl: row.realized_pnl,
    feesPaid: row.fees_paid,
    fundingPaid: row.funding_paid,
    slippagePaid: row.slippage_paid,
    config: JSON.parse(row.config_json) as PaperTradingConfig,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    liquidatedAt: row.liquidated_at === null ? null : new Date(row.liquidated_at).toISOString(),
  };
}

function toPosition(row: PositionRow): PaperPosition {
  return {
    id: row.id,
    accountId: row.account_id,
    pairKey: row.pair_key,
    leaderLeg: {
      symbol: row.leader,
      direction: direction(row.leader_direction),
      size: row.leader_size,
      price: row.leader_entry_px,
      notional: row.leader_notional,
    },
    followerLeg: {
      symbol: row.follower,
      direction: direction(row.follower_direction),
      size: row.follower_size,
      price: row.follower_entry_px,
      notional: row.follower_notional,
    },
    lagBars: row.lag_bars,
    side: row.side as PaperPositionSide,
    notional: row.notional,
    margin: row.margin,
    entryFee: row.entry_fee,
    entrySlippage: row.entry_slippage,
    fundingAccrued: row.funding_accrued,
    fundingSettledThrough: row.funding_settled_through,
    takeProfitPct: row.take_profit_pct,
    stopLossPct: row.stop_loss_pct,
    maxHoldBars: row.max_hold_bars,
    entryBarTimestamp: row.entry_bar_timestamp,
    openedAt: new Date(row.opened_at).toISOString(),
  };
}

function toOrder(row: OrderRow): PaperOrder {
  return {
    id: row.id,
    accountId: row.account_id,
    barTimestamp: row.bar_timestamp,
    pairKey: row.pair_key,
    leader: row.leader,
    follower: row.follower,
    intent: row.intent as PaperOrderIntent,
    side: row.side as PaperPositionSide,
    status: row.status === 'skipped' ? 'skipped' : 'filled',
    skipReason: row.skip_reason as PaperSkipReason | null,
    signalZ: row.signal_z,
    requestedNotional: row.requested_notional,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function toTrade(row: TradeRow): PaperTrade {
  return {
    id: row.id,
    accountId: row.account_id,
    orderId: row.order_id,
    positionId: row.position_id,
    pairKey: row.pair_key,
    barTimestamp: row.bar_timestamp,
    action: row.action as PaperOrderIntent,
    side: row.side as PaperPositionSide,
    exitReason: row.exit_reason as PaperTrade['exitReason'],
    leaderLeg: {
      symbol: row.leader,
      direction: direction(row.leader_direction),
      size: row.leader_size,
      price: row.leader_px,
      notional: row.leader_notional,
    },
    followerLeg: {
      symbol: row.follower,
      direction: direction(row.follower_direction),
      size: row.follower_size,
      price: row.follower_px,
      notional: row.follower_notional,
    },
    notional: row.notional,
    fees: row.fees,
    slippage: row.slippage,
    funding: row.funding,
    pnl: row.pnl,
    returnPct: row.return_pct,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function toEquityPoint(row: EquityRow): PaperEquityPoint {
  return {
    barTimestamp: row.bar_timestamp,
    equity: row.equity,
    cash: row.cash,
    unrealizedPnl: row.unrealized_pnl,
    marginUsed: row.margin_used,
    grossNotional: row.gross_notional,
    openPositions: row.open_positions,
  };
}

export interface AccountMutation {
  cash: number;
  realizedPnl: number;
  feesPaid: number;
  fundingPaid: number;
  slippagePaid: number;
  status?: PaperAccount['status'];
  liquidatedAt?: number | null;
}

export interface NewOrder {
  accountId: string;
  barTimestamp: number;
  pairKey: string;
  leader: string;
  follower: string;
  intent: PaperOrderIntent;
  side: PaperPositionSide;
  status: PaperOrder['status'];
  skipReason?: PaperSkipReason | null;
  signalZ?: number | null;
  requestedNotional?: number;
}

export interface NewTrade {
  accountId: string;
  orderId: string;
  positionId: string;
  pairKey: string;
  barTimestamp: number;
  action: PaperOrderIntent;
  side: PaperPositionSide;
  exitReason: PaperTrade['exitReason'];
  leaderLeg: PaperLeg;
  followerLeg: PaperLeg;
  notional: number;
  fees: number;
  slippage: number;
  funding: number;
  pnl: number;
  returnPct: number;
}

export type NewPosition = Omit<PaperPosition, 'id' | 'openedAt'>;

/**
 * 模拟交易账本的数据访问层。
 *
 * 服务本身不缓存账户或持仓：每次评估都从这里读，写完即落库。
 * 这样进程重启后账户状态可以完整恢复（STRATEGY.md 第 8 节）。
 */
export class PaperRepository {
  constructor(private readonly database: DatabaseClient) {}

  createAccount(options: {
    name: string;
    initialCapital: number;
    config: PaperTradingConfig;
  }): PaperAccount {
    const id = randomUUID();
    const now = Date.now();
    this.database.db.prepare(`
      INSERT INTO paper_accounts
        (id, name, status, initial_capital, cash, realized_pnl, fees_paid,
         funding_paid, slippage_paid, config_json, created_at, updated_at)
      VALUES (?, ?, 'active', ?, ?, 0, 0, 0, 0, ?, ?, ?)
    `).run(
      id,
      options.name,
      options.initialCapital,
      options.initialCapital,
      JSON.stringify(options.config),
      now,
      now,
    );
    return this.account(id)!;
  }

  /** 首版只维护一个模拟账户；多账户留给后续阶段。 */
  currentAccount(): PaperAccount | null {
    const row = this.database.db
      .prepare('SELECT * FROM paper_accounts ORDER BY created_at ASC LIMIT 1')
      .get() as AccountRow | undefined;
    return row ? toAccount(row) : null;
  }

  account(id: string): PaperAccount | null {
    const row = this.database.db
      .prepare('SELECT * FROM paper_accounts WHERE id = ?')
      .get(id) as AccountRow | undefined;
    return row ? toAccount(row) : null;
  }

  /** 重置账户：清空账本但保留账户 ID，避免前端已保存的引用失效。 */
  resetAccount(options: {
    id: string;
    initialCapital: number;
    config: PaperTradingConfig;
  }): PaperAccount {
    const now = Date.now();
    this.database.transaction(() => {
      const db = this.database.db;
      db.prepare('DELETE FROM paper_trades WHERE account_id = ?').run(options.id);
      db.prepare('DELETE FROM paper_orders WHERE account_id = ?').run(options.id);
      db.prepare('DELETE FROM paper_positions WHERE account_id = ?').run(options.id);
      db.prepare('DELETE FROM paper_equity_snapshots WHERE account_id = ?').run(options.id);
      db.prepare(`
        UPDATE paper_accounts SET
          status = 'active', initial_capital = ?, cash = ?, realized_pnl = 0,
          fees_paid = 0, funding_paid = 0, slippage_paid = 0, config_json = ?,
          updated_at = ?, liquidated_at = NULL
        WHERE id = ?
      `).run(
        options.initialCapital,
        options.initialCapital,
        JSON.stringify(options.config),
        now,
        options.id,
      );
    });
    return this.account(options.id)!;
  }

  updateAccount(id: string, mutation: AccountMutation): void {
    this.database.db.prepare(`
      UPDATE paper_accounts SET
        cash = ?, realized_pnl = ?, fees_paid = ?, funding_paid = ?, slippage_paid = ?,
        status = COALESCE(?, status),
        liquidated_at = CASE WHEN ? = 1 THEN ? ELSE liquidated_at END,
        updated_at = ?
      WHERE id = ?
    `).run(
      mutation.cash,
      mutation.realizedPnl,
      mutation.feesPaid,
      mutation.fundingPaid,
      mutation.slippagePaid,
      mutation.status ?? null,
      mutation.liquidatedAt === undefined ? 0 : 1,
      mutation.liquidatedAt ?? null,
      Date.now(),
      id,
    );
  }

  openPositions(accountId: string): PaperPosition[] {
    const rows = this.database.db
      .prepare('SELECT * FROM paper_positions WHERE account_id = ? ORDER BY opened_at ASC')
      .all(accountId) as unknown as PositionRow[];
    return rows.map(toPosition);
  }

  insertPosition(position: NewPosition): PaperPosition {
    const id = randomUUID();
    const now = Date.now();
    this.database.db.prepare(`
      INSERT INTO paper_positions
        (id, account_id, pair_key, leader, follower, lag_bars, side,
         leader_direction, follower_direction, leader_size, follower_size,
         leader_entry_px, follower_entry_px, leader_notional, follower_notional,
         notional, margin, entry_fee, entry_slippage, funding_accrued,
         funding_settled_through, take_profit_pct, stop_loss_pct, max_hold_bars,
         entry_bar_timestamp, opened_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      position.accountId,
      position.pairKey,
      position.leaderLeg.symbol,
      position.followerLeg.symbol,
      position.lagBars,
      position.side,
      position.leaderLeg.direction,
      position.followerLeg.direction,
      position.leaderLeg.size,
      position.followerLeg.size,
      position.leaderLeg.price,
      position.followerLeg.price,
      position.leaderLeg.notional,
      position.followerLeg.notional,
      position.notional,
      position.margin,
      position.entryFee,
      position.entrySlippage,
      position.fundingAccrued,
      position.fundingSettledThrough,
      position.takeProfitPct,
      position.stopLossPct,
      position.maxHoldBars,
      position.entryBarTimestamp,
      now,
      now,
    );
    return { ...position, id, openedAt: new Date(now).toISOString() };
  }

  /** funding 逐小时结算后推进水位，避免同一小时被计提两次。 */
  updatePositionFunding(id: string, fundingAccrued: number, settledThrough: number): void {
    this.database.db.prepare(`
      UPDATE paper_positions
      SET funding_accrued = ?, funding_settled_through = ?, updated_at = ?
      WHERE id = ?
    `).run(fundingAccrued, settledThrough, Date.now(), id);
  }

  deletePosition(id: string): void {
    this.database.db.prepare('DELETE FROM paper_positions WHERE id = ?').run(id);
  }

  insertOrder(order: NewOrder): PaperOrder {
    const id = randomUUID();
    const now = Date.now();
    this.database.db.prepare(`
      INSERT INTO paper_orders
        (id, account_id, bar_timestamp, pair_key, leader, follower, intent, side,
         status, skip_reason, signal_z, requested_notional, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      order.accountId,
      order.barTimestamp,
      order.pairKey,
      order.leader,
      order.follower,
      order.intent,
      order.side,
      order.status,
      order.skipReason ?? null,
      order.signalZ ?? null,
      order.requestedNotional ?? 0,
      now,
    );
    return {
      id,
      accountId: order.accountId,
      barTimestamp: order.barTimestamp,
      pairKey: order.pairKey,
      leader: order.leader,
      follower: order.follower,
      intent: order.intent,
      side: order.side,
      status: order.status,
      skipReason: order.skipReason ?? null,
      signalZ: order.signalZ ?? null,
      requestedNotional: order.requestedNotional ?? 0,
      createdAt: new Date(now).toISOString(),
    };
  }

  insertTrade(trade: NewTrade): PaperTrade {
    const id = randomUUID();
    const now = Date.now();
    this.database.db.prepare(`
      INSERT INTO paper_trades
        (id, account_id, order_id, position_id, pair_key, bar_timestamp, action, side,
         exit_reason, leader, follower, leader_direction, follower_direction,
         leader_size, follower_size, leader_px, follower_px, leader_notional,
         follower_notional, notional, fees, slippage, funding, pnl, return_pct, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      trade.accountId,
      trade.orderId,
      trade.positionId,
      trade.pairKey,
      trade.barTimestamp,
      trade.action,
      trade.side,
      trade.exitReason,
      trade.leaderLeg.symbol,
      trade.followerLeg.symbol,
      trade.leaderLeg.direction,
      trade.followerLeg.direction,
      trade.leaderLeg.size,
      trade.followerLeg.size,
      trade.leaderLeg.price,
      trade.followerLeg.price,
      trade.leaderLeg.notional,
      trade.followerLeg.notional,
      trade.notional,
      trade.fees,
      trade.slippage,
      trade.funding,
      trade.pnl,
      trade.returnPct,
      now,
    );
    return { ...trade, id, createdAt: new Date(now).toISOString() };
  }

  saveEquitySnapshot(accountId: string, point: PaperEquityPoint): void {
    this.database.db.prepare(`
      INSERT INTO paper_equity_snapshots
        (account_id, bar_timestamp, captured_at, cash, equity, unrealized_pnl,
         margin_used, gross_notional, open_positions)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      accountId,
      point.barTimestamp,
      Date.now(),
      point.cash,
      point.equity,
      point.unrealizedPnl,
      point.marginUsed,
      point.grossNotional,
      point.openPositions,
    );
  }

  /**
   * 该 bar 是否已经评估过。每次评估必写一份权益快照，所以它的主键就是
   * 「该 15m bar 已评估」的标记，重复执行不会产生第二笔订单。
   */
  hasEvaluated(accountId: string, barTimestamp: number): boolean {
    const row = this.database.db
      .prepare('SELECT 1 AS hit FROM paper_equity_snapshots WHERE account_id = ? AND bar_timestamp = ?')
      .get(accountId, barTimestamp) as { hit?: number } | undefined;
    return row?.hit === 1;
  }

  equityCurve(accountId: string, limit = 720): PaperEquityPoint[] {
    const rows = this.database.db.prepare(`
      SELECT bar_timestamp, cash, equity, unrealized_pnl, margin_used,
             gross_notional, open_positions
      FROM paper_equity_snapshots WHERE account_id = ?
      ORDER BY bar_timestamp DESC LIMIT ?
    `).all(accountId, limit) as unknown as EquityRow[];
    return rows.map(toEquityPoint).reverse();
  }

  trades(accountId: string, limit = 200): PaperTrade[] {
    const rows = this.database.db
      .prepare('SELECT * FROM paper_trades WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(accountId, limit) as unknown as TradeRow[];
    return rows.map(toTrade);
  }

  orders(accountId: string, limit = 200): PaperOrder[] {
    const rows = this.database.db
      .prepare('SELECT * FROM paper_orders WHERE account_id = ? ORDER BY bar_timestamp DESC, rowid DESC LIMIT ?')
      .all(accountId, limit) as unknown as OrderRow[];
    return rows.map(toOrder);
  }

  closedTradeStats(accountId: string): { count: number; wins: number } {
    const row = this.database.db.prepare(`
      SELECT COUNT(*) AS count, SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END) AS wins
      FROM paper_trades WHERE account_id = ? AND action = 'close'
    `).get(accountId) as { count?: number; wins?: number } | undefined;
    return { count: row?.count ?? 0, wins: row?.wins ?? 0 };
  }
}
