import { createHash, randomUUID } from 'node:crypto';

import type {
  AssetContext,
  MarketMetadata,
  MarketRankingItem,
  MarketRankingSnapshot,
} from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';

interface StoredRankingRow {
  snapshot_id: string;
  captured_at: number;
  universe_count: number;
  eligible_count: number;
  symbol: string | null;
  sz_decimals: number;
  max_leverage: number;
  margin_table_id: number | null;
  is_delisted: number;
  only_isolated: number;
  mark_px: number;
  mid_px: number | null;
  oracle_px: number | null;
  prev_day_px: number | null;
  funding: number | null;
  premium: number | null;
  open_interest: number | null;
  day_ntl_vlm: number;
  day_base_vlm: number | null;
  impact_bid_px: number | null;
  impact_ask_px: number | null;
  spread_bps: number | null;
  rank: number;
}

function universeHash(markets: MarketMetadata[]): string {
  const serialized = markets
    .map((market) =>
      [
        market.symbol,
        market.szDecimals,
        market.maxLeverage,
        market.isDelisted,
        market.onlyIsolated,
      ].join(':'),
    )
    .join('|');
  return createHash('sha256').update(serialized).digest('hex');
}

function toSnapshot(rows: StoredRankingRow[]): MarketRankingSnapshot | null {
  const first = rows[0];
  if (!first) return null;
  return {
    id: first.snapshot_id,
    capturedAt: new Date(first.captured_at).toISOString(),
    universeCount: first.universe_count,
    eligibleCount: first.eligible_count,
    rankings: rows.filter((row): row is StoredRankingRow & { symbol: string } => typeof row.symbol === 'string').map((row) => ({
      symbol: row.symbol,
      szDecimals: row.sz_decimals,
      maxLeverage: row.max_leverage,
      marginTableId: row.margin_table_id,
      isDelisted: row.is_delisted === 1,
      onlyIsolated: row.only_isolated === 1,
      markPx: row.mark_px,
      midPx: row.mid_px,
      oraclePx: row.oracle_px,
      prevDayPx: row.prev_day_px,
      funding: row.funding,
      premium: row.premium,
      openInterest: row.open_interest,
      dayNtlVlm: row.day_ntl_vlm,
      dayBaseVlm: row.day_base_vlm,
      impactBidPx: row.impact_bid_px,
      impactAskPx: row.impact_ask_px,
      spreadBps: row.spread_bps,
      rank: row.rank,
    })),
  };
}

export class MarketRepository {
  constructor(private readonly database: DatabaseClient) {}

  saveSnapshot(options: {
    markets: MarketMetadata[];
    contexts: Array<AssetContext | null>;
    rankings: MarketRankingItem[];
  }): MarketRankingSnapshot {
    const id = randomUUID();
    const capturedAt = Date.now();
    const db = this.database.db;

    const upsertMarket = db.prepare(`
      INSERT INTO markets
        (symbol, market_type, sz_decimals, max_leverage, margin_table_id,
         is_delisted, only_isolated, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET
        sz_decimals = excluded.sz_decimals,
        max_leverage = excluded.max_leverage,
        margin_table_id = excluded.margin_table_id,
        is_delisted = excluded.is_delisted,
        only_isolated = excluded.only_isolated,
        updated_at = excluded.updated_at
    `);
    const insertSnapshot = db.prepare(`
      INSERT INTO market_snapshots
        (id, captured_at, source, universe_hash, universe_count, eligible_count)
      VALUES (?, ?, 'hyperliquid-info', ?, ?, ?)
    `);
    const insertContext = db.prepare(`
      INSERT INTO asset_context_snapshots
        (snapshot_id, symbol, mark_px, mid_px, oracle_px, prev_day_px, funding, premium,
         open_interest, day_ntl_vlm, day_base_vlm, impact_bid_px, impact_ask_px,
         captured_at, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRanking = db.prepare(`
      INSERT INTO market_rankings
        (snapshot_id, symbol, rank, day_ntl_vlm, mark_px, spread_bps, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    this.database.transaction(() => {
      for (const market of options.markets) {
        upsertMarket.run(
          market.symbol,
          market.marketType ?? 'native',
          market.szDecimals,
          market.maxLeverage,
          market.marginTableId,
          market.isDelisted ? 1 : 0,
          market.onlyIsolated ? 1 : 0,
          capturedAt,
        );
      }
      insertSnapshot.run(
        id,
        capturedAt,
        universeHash(options.markets),
        options.markets.length,
        options.rankings.length,
      );
      for (const context of options.contexts) {
        if (!context) continue;
        insertContext.run(
          id,
          context.symbol,
          context.markPx,
          context.midPx,
          context.oraclePx,
          context.prevDayPx,
          context.funding,
          context.premium,
          context.openInterest,
          context.dayNtlVlm,
          context.dayBaseVlm,
          context.impactBidPx,
          context.impactAskPx,
          capturedAt,
          JSON.stringify(context),
        );
      }
      for (const ranking of options.rankings) {
        insertRanking.run(
          id,
          ranking.symbol,
          ranking.rank,
          ranking.dayNtlVlm,
          ranking.markPx,
          ranking.spreadBps,
          capturedAt,
        );
      }
    });

    return {
      id,
      capturedAt: new Date(capturedAt).toISOString(),
      universeCount: options.markets.length,
      eligibleCount: options.rankings.length,
      rankings: options.rankings,
    };
  }

  latestSnapshot(): MarketRankingSnapshot | null {
    return this.snapshotById(null);
  }

  getSnapshot(id: string): MarketRankingSnapshot | null {
    return this.snapshotById(id);
  }

  /**
   * 返回不晚于 as-of 时点的最近快照。动态历史回测只能调用这个接口，
   * 不允许以 latestSnapshot() 代替，否则会把未来的市场池带回历史。
   */
  snapshotAtOrBefore(asOf: number): { snapshot: MarketRankingSnapshot; capturedAt: number; ageMs: number } | null {
    const row = this.database.db
      .prepare('SELECT id, captured_at FROM market_snapshots WHERE captured_at <= ? ORDER BY captured_at DESC LIMIT 1')
      .get(asOf) as { id?: string; captured_at?: number } | undefined;
    if (!row?.id || typeof row.captured_at !== 'number') return null;
    const snapshot = this.snapshotById(row.id);
    if (!snapshot) return null;
    return { snapshot, capturedAt: row.captured_at, ageMs: Math.max(0, asOf - row.captured_at) };
  }

  /**
   * 用于独立日 K 市场池回补的已知市场。
   * 历史 walk-forward 默认保留下架市场；当前市场池准备可显式排除它们，
   * 避免对已经停止交易的 symbol 每次重复请求一个必然为空的最新日 K 窗口。
   */
  allKnownSymbols(options?: { includeDelisted?: boolean }): string[] {
    const where = options?.includeDelisted === false ? ' WHERE is_delisted = 0' : '';
    const rows = this.database.db
      .prepare(`SELECT symbol FROM markets${where} ORDER BY symbol ASC`)
      .all() as Array<{ symbol?: string }>;
    return rows.map((row) => row.symbol).filter((symbol): symbol is string => typeof symbol === 'string' && symbol.length > 0);
  }

  snapshotCoverage(startTime: number, endTime: number): Array<{ id: string; capturedAt: number; eligibleCount: number }> {
    const rows = this.database.db.prepare(`
      SELECT id, captured_at, eligible_count AS eligibleCount
      FROM market_snapshots
      WHERE captured_at >= ? AND captured_at < ?
      ORDER BY captured_at ASC
    `).all(startTime, endTime) as unknown as Array<{ id: string; capturedAt: number; eligibleCount: number }>;
    return rows;
  }

  private snapshotById(id: string | null): MarketRankingSnapshot | null {
    const predicate = id === null
      ? `snapshot.id = (SELECT id FROM market_snapshots ORDER BY captured_at DESC LIMIT 1)`
      : 'snapshot.id = ?';
    const rows = this.database.db
      .prepare(`
        SELECT
          snapshot.id AS snapshot_id,
          snapshot.captured_at,
          snapshot.universe_count,
          snapshot.eligible_count,
          ranking.symbol,
          market.sz_decimals,
          market.max_leverage,
          market.margin_table_id,
          market.is_delisted,
          market.only_isolated,
          context.mark_px,
          context.mid_px,
          context.oracle_px,
          context.prev_day_px,
          context.funding,
          context.premium,
          context.open_interest,
          ranking.day_ntl_vlm,
          context.day_base_vlm,
          context.impact_bid_px,
          context.impact_ask_px,
          ranking.spread_bps,
          ranking.rank
        FROM market_snapshots AS snapshot
        LEFT JOIN market_rankings AS ranking ON ranking.snapshot_id = snapshot.id
        LEFT JOIN markets AS market ON market.symbol = ranking.symbol
        LEFT JOIN asset_context_snapshots AS context
          ON context.snapshot_id = snapshot.id AND context.symbol = ranking.symbol
        WHERE ${predicate}
        ORDER BY ranking.rank ASC
      `)
      .all(...(id === null ? [] : [id])) as unknown as StoredRankingRow[];
    return toSnapshot(rows);
  }

  latestSnapshotAt(): string | null {
    const row = this.database.db
      .prepare('SELECT captured_at FROM market_snapshots ORDER BY captured_at DESC LIMIT 1')
      .get() as { captured_at?: number } | undefined;
    return typeof row?.captured_at === 'number'
      ? new Date(row.captured_at).toISOString()
      : null;
  }
}
