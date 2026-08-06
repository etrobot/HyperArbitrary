/**
 * schema 变更后必须递增。`CREATE TABLE IF NOT EXISTS` 不会修改已存在的表，
 * 所以版本号是唯一能发现"本地库结构过期"的手段。
 */
export const SCHEMA_VERSION = 7;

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

  CREATE TABLE IF NOT EXISTS candles (
    symbol TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    close_timestamp INTEGER NOT NULL,
    interval TEXT NOT NULL DEFAULT '1h',
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    volume REAL NOT NULL,
    estimated_notional_volume REAL NOT NULL,
    source TEXT NOT NULL DEFAULT 'hyperliquid-candle',
    PRIMARY KEY (symbol, timestamp, interval)
  );

  CREATE TABLE IF NOT EXISTS funding_rates (
    symbol TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    funding_rate REAL NOT NULL,
    source TEXT NOT NULL DEFAULT 'hyperliquid-funding',
    PRIMARY KEY (symbol, timestamp)
  );

  CREATE INDEX IF NOT EXISTS candles_symbol_time_idx ON candles(symbol, timestamp);
  CREATE INDEX IF NOT EXISTS funding_symbol_time_idx ON funding_rates(symbol, timestamp);

  CREATE TABLE IF NOT EXISTS research_runs (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    progress REAL NOT NULL DEFAULT 1,
    data_cutoff INTEGER,
    dataset_version TEXT,
    strategy_version TEXT,
    cache_key TEXT,
    stage TEXT NOT NULL DEFAULT 'queued',
    error TEXT,
    config_json TEXT NOT NULL,
    result_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS backtest_runs (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    progress REAL NOT NULL DEFAULT 1,
    data_cutoff INTEGER,
    dataset_version TEXT,
    strategy_version TEXT,
    cache_key TEXT,
    stage TEXT NOT NULL DEFAULT 'queued',
    error TEXT,
    config_json TEXT NOT NULL,
    result_json TEXT NOT NULL
  );

  -- 模拟交易账本。只由 paper trading 服务写入，回测不碰这几张表。
  CREATE TABLE IF NOT EXISTS paper_accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    initial_capital REAL NOT NULL,
    cash REAL NOT NULL,
    realized_pnl REAL NOT NULL DEFAULT 0,
    fees_paid REAL NOT NULL DEFAULT 0,
    funding_paid REAL NOT NULL DEFAULT 0,
    slippage_paid REAL NOT NULL DEFAULT 0,
    config_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    liquidated_at INTEGER
  );

  -- 一行 = 一个配对的两条腿。拆成两行会让保证金、止盈止损和超时判定
  -- 失去"按配对合计"的口径（STRATEGY.md 7.3）。
  CREATE TABLE IF NOT EXISTS paper_positions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    pair_key TEXT NOT NULL,
    leader TEXT NOT NULL,
    follower TEXT NOT NULL,
    lag_bars INTEGER NOT NULL,
    side TEXT NOT NULL,
    leader_direction INTEGER NOT NULL,
    follower_direction INTEGER NOT NULL,
    leader_size REAL NOT NULL,
    follower_size REAL NOT NULL,
    leader_entry_px REAL NOT NULL,
    follower_entry_px REAL NOT NULL,
    leader_notional REAL NOT NULL,
    follower_notional REAL NOT NULL,
    notional REAL NOT NULL,
    margin REAL NOT NULL,
    entry_fee REAL NOT NULL,
    entry_slippage REAL NOT NULL,
    funding_accrued REAL NOT NULL DEFAULT 0,
    funding_settled_through INTEGER NOT NULL,
    take_profit_pct REAL NOT NULL,
    stop_loss_pct REAL NOT NULL,
    max_hold_bars INTEGER NOT NULL,
    entry_bar_timestamp INTEGER NOT NULL,
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    -- STRATEGY.md 7.1：同一配对在持仓期间不得重复开仓
    UNIQUE (account_id, pair_key)
  );

  -- (account_id, bar_timestamp, pair_key) 唯一：小时任务的幂等由约束保证，
  -- 而不是应用层判断（DATA_MODEL.md 第 2 节）。
  CREATE TABLE IF NOT EXISTS paper_orders (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    bar_timestamp INTEGER NOT NULL,
    pair_key TEXT NOT NULL,
    leader TEXT NOT NULL,
    follower TEXT NOT NULL,
    intent TEXT NOT NULL,
    side TEXT NOT NULL,
    status TEXT NOT NULL,
    skip_reason TEXT,
    signal_z REAL,
    requested_notional REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (account_id, bar_timestamp, pair_key)
  );

  CREATE TABLE IF NOT EXISTS paper_trades (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    order_id TEXT NOT NULL,
    position_id TEXT NOT NULL,
    pair_key TEXT NOT NULL,
    bar_timestamp INTEGER NOT NULL,
    action TEXT NOT NULL,
    side TEXT NOT NULL,
    exit_reason TEXT,
    leader TEXT NOT NULL,
    follower TEXT NOT NULL,
    leader_direction INTEGER NOT NULL,
    follower_direction INTEGER NOT NULL,
    leader_size REAL NOT NULL,
    follower_size REAL NOT NULL,
    leader_px REAL NOT NULL,
    follower_px REAL NOT NULL,
    leader_notional REAL NOT NULL,
    follower_notional REAL NOT NULL,
    notional REAL NOT NULL,
    fees REAL NOT NULL DEFAULT 0,
    slippage REAL NOT NULL DEFAULT 0,
    funding REAL NOT NULL DEFAULT 0,
    pnl REAL NOT NULL DEFAULT 0,
    return_pct REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  -- 每次评估必写一行，其主键同时是"这个 bar 已经跑过"的标记。
  CREATE TABLE IF NOT EXISTS paper_equity_snapshots (
    account_id TEXT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    bar_timestamp INTEGER NOT NULL,
    captured_at INTEGER NOT NULL,
    cash REAL NOT NULL,
    equity REAL NOT NULL,
    unrealized_pnl REAL NOT NULL,
    margin_used REAL NOT NULL,
    gross_notional REAL NOT NULL,
    open_positions INTEGER NOT NULL,
    PRIMARY KEY (account_id, bar_timestamp)
  );

  CREATE INDEX IF NOT EXISTS paper_orders_account_bar_idx
    ON paper_orders(account_id, bar_timestamp DESC);
  CREATE INDEX IF NOT EXISTS paper_trades_account_time_idx
    ON paper_trades(account_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS paper_positions_account_idx
    ON paper_positions(account_id);

  -- 参数寻优任务与明细（Phase 6 持久化）
  CREATE TABLE IF NOT EXISTS optimization_runs (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    progress REAL NOT NULL DEFAULT 0,
    strategy_version TEXT,
    dataset_version TEXT,
    data_cutoff INTEGER,
    cache_key TEXT,
    stage TEXT NOT NULL DEFAULT 'queued',
    config_json TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    completed_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS optimization_trials (
    run_id TEXT NOT NULL REFERENCES optimization_runs(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    stage TEXT NOT NULL,
    params_json TEXT NOT NULL,
    in_sample_json TEXT NOT NULL,
    validation_json TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    cache_hit INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, idx)
  );

  CREATE TABLE IF NOT EXISTS optimization_sensitivity (
    run_id TEXT NOT NULL REFERENCES optimization_runs(id) ON DELETE CASCADE,
    axis_key TEXT NOT NULL,
    values_json TEXT NOT NULL,
    metrics_json TEXT NOT NULL,
    is_sensitive INTEGER NOT NULL,
    is_plateau INTEGER NOT NULL,
    recommended_min REAL,
    recommended_max REAL,
    PRIMARY KEY (run_id, axis_key)
  );

  CREATE TABLE IF NOT EXISTS data_backfill_runs (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    progress REAL NOT NULL DEFAULT 0,
    days INTEGER NOT NULL,
    start_time INTEGER NOT NULL,
    end_time INTEGER NOT NULL,
    symbols_json TEXT NOT NULL,
    results_json TEXT,
    error TEXT,
    cancelled INTEGER NOT NULL DEFAULT 0,
    completed_at INTEGER
  );

  -- 一键研究 / 回测编排任务。子任务 id 和阶段结果均持久化，服务重启后可继续轮询。
  CREATE TABLE IF NOT EXISTS pipeline_runs (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    stage TEXT NOT NULL DEFAULT 'snapshot',
    progress REAL NOT NULL DEFAULT 0,
    snapshot_id TEXT NOT NULL DEFAULT '',
    symbols_json TEXT NOT NULL DEFAULT '[]',
    end_time INTEGER NOT NULL,
    required_bars INTEGER NOT NULL DEFAULT 0,
    readiness_json TEXT,
    excluded_json TEXT NOT NULL DEFAULT '[]',
    backfill_run_id TEXT,
    research_run_id TEXT,
    pair_backtests_json TEXT NOT NULL DEFAULT '[]',
    portfolio_backtest_run_id TEXT,
    result_json TEXT,
    warnings_json TEXT NOT NULL DEFAULT '[]',
    request_json TEXT NOT NULL,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS pipeline_runs_status_idx ON pipeline_runs(status, updated_at DESC);
`;
