# HyperArbitrary 数据模型

## 1. 数据流

```text
Hyperliquid Info API
  metaAndAssetCtxs   （单次请求同时返回 universe 与 assetCtxs）
        |
        v
market_snapshots / asset_context_snapshots
        |
        +--> market_rankings   （成交额 Top 50 研究范围）
        +--> pair discovery

  fundingHistory                    candleSnapshot
        |                                 |
        v                                 v
  funding_rates                       candles
        |                                 |
        +----> nodejs-polars pivot / alignment
                          |
                          v
        shared MarketFrame (open / close / return / funding / validity masks)
                          |
                          +----> Lead-Lag research
                          +----> portfolio / walk-forward backtest
```

**`meta` 与 `metaAndAssetCtxs` 不得分两次请求。** `metaAndAssetCtxs` 的第 0 元素已包含完整 `meta`（`universe`、`marginTables`、`collateralToken`），而 `universe` 与 `assetCtxs` 只靠**数组下标**对齐。分两次请求时，若期间发生上架或下架，两份 universe 长度不一致，行情会静默错配到错误的合约上。

## 2. 核心实体

### `schema_meta`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `key` | TEXT PK | 元数据键 |
| `value` | TEXT | 元数据值 |

必须写入 `schema_version`。`CREATE TABLE IF NOT EXISTS` 不会修改已存在的表，缺少版本号时本地库结构过期只会表现为运行期的列缺失错误。启动时版本不匹配直接报错，提示迁移或重建。

### `markets`

当前可研究的永续合约元数据。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `symbol` | TEXT PK | Hyperliquid 原始合约名，例如 `BTC` |
| `market_type` | TEXT | 首版固定为 `perp` |
| `sz_decimals` | INTEGER | 数量精度 |
| `max_leverage` | REAL | 最大杠杆 |
| `margin_table_id` | INTEGER | 保证金表 ID |
| `is_delisted` | INTEGER | 逻辑下架标记 |
| `only_isolated` | INTEGER | 仅逐仓标记；保留为研究/回测执行特征 |
| `updated_at` | INTEGER | 更新时间戳 |

### `market_snapshots`

每次取得 `metaAndAssetCtxs` 的 universe 快照。用于记录当时的市场池版本。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | 快照 ID |
| `captured_at` | INTEGER | 采集时间 |
| `source` | TEXT | `hyperliquid-info` |
| `universe_hash` | TEXT | universe 内容哈希 |
| `universe_count` | INTEGER | universe 合约总数（含已下架） |
| `eligible_count` | INTEGER | 按成交额排序后保存的 Top 50 合约数（历史字段名保留） |

`universe_count` 与 `eligible_count` 必须分开记录：前者是全量市场数，后者是当前快照实际保存的成交额 Top 50 数量，是回测口径的真正边界。

### `asset_context_snapshots`

`metaAndAssetCtxs` 与 universe 按下标匹配后的实时上下文。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `snapshot_id` | TEXT | 对应市场快照 |
| `symbol` | TEXT | 合约名 |
| `mark_px` | REAL | 标记价格 |
| `mid_px` | REAL | 盘口中价；盘口为空时为 NULL |
| `oracle_px` | REAL | 预言机价格 |
| `prev_day_px` | REAL | 24 小时前价格 |
| `funding` | REAL | 当前小时资金费率 |
| `premium` | REAL | 溢价 |
| `open_interest` | REAL | 当前持仓量 |
| `day_ntl_vlm` | REAL | 24 小时名义成交额 |
| `day_base_vlm` | REAL | 24 小时基础资产成交量 |
| `impact_bid_px` | REAL | `impactPxs[0]` |
| `impact_ask_px` | REAL | `impactPxs[1]` |
| `captured_at` | INTEGER | 采集时间 |
| `raw_json` | TEXT | 原始 context，便于排查 |

主键为 `(snapshot_id, symbol)`。

`impact_bid_px` / `impact_ask_px` 必须落成独立列而不是只留在 `raw_json` 里：可执行性评分（`STRATEGY.md` 第 6 节，占 20 分）和成本地板约束都依赖 impact 价差，埋在 JSON 里无法参与 SQL 过滤与时序回溯。

索引为 `(symbol, captured_at DESC)`，用于按合约回溯 funding、持仓量和成交额时序。**不建 `(captured_at, day_ntl_vlm)` 索引**：排行始终按 `snapshot_id` 分组生成，该组合无查询命中它。

### `market_rankings`

由某次资产上下文快照生成的成交额 Top 50 结果。该表保存"当时 Top 50 是谁、如何排序"，不重新覆盖原始快照。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `snapshot_id` | TEXT | 对应资产上下文快照 |
| `symbol` | TEXT | 合约名 |
| `rank` | INTEGER | 成交额排名（仅排序，入池条件见过滤器） |
| `day_ntl_vlm` | REAL | 排名使用的 24 小时名义成交额 |
| `mark_px` | REAL | 排行时的标记价格 |
| `spread_bps` | REAL | 入池时的 impact 价差（bp） |
| `created_at` | INTEGER | 生成时间 |

主键为 `(snapshot_id, symbol)`，`(snapshot_id, rank)` 唯一并建索引。

### `hourly_bars`

规范化后的 OHLCV，来源为 `candleSnapshot`。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `symbol` | TEXT | 合约名，对应响应中的 `s` |
| `timestamp` | INTEGER | bar 开始时间 `t`，UTC 毫秒 |
| `close_time` | INTEGER | bar 结束时间 `T`，用于判断是否为未收盘 bar |
| `open` / `high` / `low` / `close` | REAL | 价格，对应 `o` / `h` / `l` / `c` |
| `volume` | REAL | 基础资产数量，对应 `v` |
| `trade_count` | INTEGER | 成交笔数，对应 `n` |
| `notional_volume` | REAL | **派生字段**，非 API 返回 |
| `source` | TEXT | `hyperliquid-candle` |

主键为 `(symbol, timestamp)`。写入使用幂等 upsert，禁止重复 bar。

`candleSnapshot` 只返回 `t/T/s/i/o/c/h/l/v/n`，**没有名义成交额字段**。`notional_volume` 由 `volume * (high + low + close) / 3` 派生并标注为估算值；不得把它当作与 `dayNtlVlm` 同口径的观测值。

采集约束：

- 单次响应上限 5000 根。实测请求 400 天区间只返回最近的 5001 根，即服务端向后截断。
- 回补必须**从当前时间向历史方向翻页**，每页以上一页最早的 `t` 作为新的 `endTime`。
- 最后一根 bar 可能未收盘（`T > now`），回测前必须按 `close_time` 剔除，否则引入未来数据。

增量回补按数据类型分别判断：如果某 symbol 的最新 bar/funding 接近请求终点（允许约 2 小时尾部延迟），则该类型跳过网络请求，即使它是较晚上市市场、请求起点之前没有历史；否则从已有最新边界或请求起点开始向历史方向分页，写入使用 upsert。该判断只保证当前数据新鲜，不等同于完整网格校验；中间缺口由 `GET /api/data/coverage` 发现，不能仅凭 `MIN/MAX(timestamp)` 判定数据完整。

数据页启动回补前先刷新一次 `market_rankings`，并把这一时刻的 Top 50 symbol 列表固定到异步任务中。回补过程不会持续刷新 ranking，因为实时市场快照与历史 candles/funding 回补是两个独立数据流。

Hyperliquid Info API 的限额按返回数据量计权重，回补客户端使用全局 1200 权重/分钟令牌桶，并对 `429` 按 `Retry-After` 退避重试。长窗口回补因此可能持续较长时间，任务应通过状态接口观察进度，而不是提高并发绕过限额。

### `funding_history`

来自 `fundingHistory` 端点（`{type, coin, startTime, endTime}`）。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `symbol` | TEXT | 合约名 |
| `time` | INTEGER | 结算时间，UTC 毫秒 |
| `funding_rate` | REAL | 该小时实际资金费率 |
| `premium` | REAL | 该小时溢价 |

主键为 `(symbol, time)`。

**历史 funding 是可重建的。** 该端点返回逐小时的历史 `fundingRate`，不需要用当前值回填，也不需要因缺失而关闭 funding 评分项。原始 `time` 可能带有毫秒级传输抖动，写入和读取时统一归一到 UTC 小时桶，再与 candle 时间轴对齐。Hyperliquid 按**小时**结算资金费，不是 8 小时，回测的 funding 成本必须按持仓覆盖的每个小时逐笔累加。

### `pair_runs` 与 `pair_rankings`

`pair_runs` 保存一次扫描的参数、数据截止时间和算法版本；`pair_rankings` 保存该运行的配对评分快照。

`pair_runs` 至少包含：

- `universe_snapshot_id`、`eligible_count`
- `lookback_bars`、`max_lag_bars`、`train_ratio`
- `hypothesis_count`（`N * (N-1) * maxLagBars`）、`fdr_q`、`fdr_passed_count`、`permutation_rounds`

配对记录至少包含：

- `leader_symbol`、`follower_symbol`、`lag_bars`
- `return_basis`（默认固定为 `raw`；见 `STRATEGY.md` 第 3 节）
- `relationship_sign`、`beta`
- `shape_similarity`、`lagged_correlation`、`synchronous_correlation`
- `lag_edge`、`directional_accuracy`
- `episode_count`、`lag_stability`
- `permutation_p_value`、`fdr_passed`
- `discovery_score`、`execution_score`、`score`
- `signal`、`quality`、`created_at`

### `research_runs` 与 `backtest_runs`

研究和静态组合回测的任务元数据与完整结果都保存在各自的 run 表中，不依赖进程内存：

- `config_json` 保存完整请求配置；研究任务也会保留本次可用序列与 readiness 输入，便于审计。
- `result_json` 保存完整研究或回测结果。研究结果包括候选配对、fold、统计漏斗和版本；回测结果包括 summary、equity curve、drawdown、regime breakdown、pair attribution 和 trades。
- `status`、`progress`、`stage`、`error` 保存任务生命周期。
- `data_cutoff`、`dataset_version`、`strategy_version` 与 `cache_key` 保存可复现性和缓存边界。

`research_runs_latest_idx` 与 `backtest_runs_latest_idx` 按 `(status, created_at DESC)` 支持快速恢复最近一次已完成结果。`GET /api/research/runs/latest` 和 `GET /api/backtest/runs/latest` 只返回 `status = completed` 且结果非空的最近任务，因此新的失败或未完成任务不会遮蔽上一次成功结果。SQLite 关闭并重新打开后，配置与结果会从 JSON 列重新解析，前端启动时据此恢复上一次研究和回测视图。

### 模拟交易表

当前 `SCHEMA_VERSION = 10`。paper 表均带有外键级联与唯一约束，只由 paper trading 服务写入，回测不碰这几张表。v4 为研究/回测任务补齐状态、进度和版本字段，v6 为研究、回测和寻优任务补齐可查询的执行阶段，v7 增加 pipeline，v8-v10 增加并扩展动态 walk-forward 回测与审计结构；支持的旧版本会在启动时就地迁移。

| 表 | 主键 / 唯一 | 核心字段 | 作用 |
| --- | --- | --- | --- |
| `paper_accounts` | `id` PK | `status`, `initial_capital`, `cash`, `realized_pnl`, `fees_paid`, `funding_paid`, `slippage_paid`, `config_json` | 账户余额、累积手续费/funding/滑点、杠杆、sigma TP/SL 倍数与 trendFilter 配置 |
| `paper_positions` | `id` PK, `(account_id, pair_key)` UNIQUE | `leader`, `follower`, `side`, `leader_size`, `follower_size`, `leader_entry_px`, `follower_entry_px`, `notional`, `margin`, `funding_accrued`, `funding_settled_through`, `take_profit_pct`, `stop_loss_pct`, `max_hold_bars` | 配对两腿仓位（单行两腿）、均价、名义价值、保证金与已计提 funding |
| `paper_orders` | `id` PK, `(account_id, bar_timestamp, pair_key)` UNIQUE | `intent`, `side`, `status`, `skip_reason`, `signal_z`, `requested_notional` | 模拟订单及跳过原因（保证同一 bar 同一配对只产生一笔订单） |
| `paper_trades` | `id` PK | `order_id`, `position_id`, `action`, `side`, `exit_reason`, `leader_px`, `follower_px`, `notional`, `fees`, `slippage`, `funding`, `pnl`, `return_pct` | 实际模拟成交归因明细 |
| `paper_equity_snapshots` | `(account_id, bar_timestamp)` PK | `captured_at`, `cash`, `equity`, `unrealized_pnl`, `margin_used`, `gross_notional`, `open_positions` | 账户权益时间序列（主键即「该 bar 已评估」标记） |

## 3. 版本与可复现性

每次扫描、回测和模拟交易均记录：

- `data_cutoff_at`
- `universe_snapshot_id`
- `strategy_version`
- `config_json`
- `config_key`

`config_key` 使用稳定排序后的 JSON 生成，用于结果缓存和重复运行去重。

Paper Trading 的建仓阈值使用 `takeProfitSigmaMult`、`stopLossSigmaMult`、`costFloorMultiple` 和 `trendFilter`，与组合回测共享 beta、sigmaSpread、lag 和趋势特征。旧的固定百分比 TP/SL 账户配置不做兼容；升级后应重置 Paper 账户，历史数据需要时重新采集。

## 4. 数据边界

- `dayNtlVlm` 是快照字段，不可直接当作历史成交额。
- 历史成交额排名使用 bar 的派生 `notional_volume` 滚动计算，并标注为估算口径。
- 历史 funding 通过 `fundingHistory` 重建，按小时累加；仅当该端点也无数据时才标记成本不完整，不得用当前 funding 回填。
- 历史 open interest 与 impact 价差**无法重建**，只有从本项目开始采集之后的快照。依赖它们的评分项在数据缺失区间必须关闭并在结果中标记，不得用当前值回填。
- 所有时间统一存 UTC，展示层再转换为本地时间。

## 5. 并发约束

API、小时调度器、回补脚本和寻优 worker 会同时打开同一个 SQLite 文件。因此：

- 连接建立时依次执行 `journal_mode = WAL`、`synchronous = NORMAL`、`foreign_keys = ON`、`busy_timeout = 8000`。
- 写事务一律使用 `BEGIN IMMEDIATE`。WAL 下用普通 `BEGIN` 起读事务再升级写锁，多写者会直接 `SQLITE_BUSY` 而非等待。
- `node:sqlite` 的 `DatabaseSync` 句柄不可跨 `worker_threads` 传递，每个 worker 必须自建连接。寻优 worker 默认只读，结果由主线程统一落库。
