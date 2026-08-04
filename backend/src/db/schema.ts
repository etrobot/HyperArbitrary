/**
 * schema 变更后必须递增。`CREATE TABLE IF NOT EXISTS` 不会修改已存在的表，
 * 所以版本号是唯一能发现"本地库结构过期"的手段。
 */
export const SCHEMA_VERSION = 1;

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS markets (
    symbol TEXT PRIMARY KEY,
    market_type TEXT NOT NULL DEFAULT 'perp',
    sz_decimals INTEGER NOT NULL,
    max_leverage REAL NOT NULL,
    margin_table_id INTEGER,
    is_delisted INTEGER NOT NULL,
    only_isolated INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_snapshots (
    id TEXT PRIMARY KEY,
    captured_at INTEGER NOT NULL,
    source TEXT NOT NULL,
    universe_hash TEXT NOT NULL,
    universe_count INTEGER NOT NULL,
    eligible_count INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS asset_context_snapshots (
    snapshot_id TEXT NOT NULL REFERENCES market_snapshots(id) ON DELETE CASCADE,
    symbol TEXT NOT NULL,
    mark_px REAL NOT NULL,
    mid_px REAL,
    oracle_px REAL,
    prev_day_px REAL,
    funding REAL,
    premium REAL,
    open_interest REAL,
    day_ntl_vlm REAL NOT NULL,
    day_base_vlm REAL,
    impact_bid_px REAL,
    impact_ask_px REAL,
    captured_at INTEGER NOT NULL,
    raw_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, symbol)
  );

  CREATE TABLE IF NOT EXISTS market_rankings (
    snapshot_id TEXT NOT NULL REFERENCES market_snapshots(id) ON DELETE CASCADE,
    symbol TEXT NOT NULL,
    rank INTEGER NOT NULL,
    day_ntl_vlm REAL NOT NULL,
    mark_px REAL NOT NULL,
    spread_bps REAL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (snapshot_id, symbol),
    UNIQUE (snapshot_id, rank)
  );

  CREATE INDEX IF NOT EXISTS market_snapshots_captured_at_idx
    ON market_snapshots(captured_at DESC);
  CREATE INDEX IF NOT EXISTS market_rankings_snapshot_rank_idx
    ON market_rankings(snapshot_id, rank);
  -- 按合约回看历史 funding / open interest / 成交额时序
  CREATE INDEX IF NOT EXISTS asset_context_symbol_time_idx
    ON asset_context_snapshots(symbol, captured_at DESC);
`;
