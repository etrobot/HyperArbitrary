# HyperArbitrary 数据模型

## 1. 数据流

```text
metaAndAssetCtxs
  -> markets / market_snapshots / asset_context_snapshots / market_rankings

candleSnapshot(interval=5m)  -> candles
candleSnapshot(interval=1d)  -> daily_candles
fundingHistory               -> funding_rates

candles + funding_rates
  -> MarketFrame / BacktestContext
  -> Lead-Lag research
  -> static portfolio backtest
  -> dynamic walk-forward backtest
  -> Paper Trading

腾讯美股 usfqkline(day) -> stock_daily_candles

stock_daily_candles（参照价 + 交易日历）
  + candles（HIP-3 股票代币 5m）+ funding_rates
  -> 休市段切分
  -> 偏离与波动率统计
  -> 核心仓 + 动态对冲回测 -> offhours_runs
```

`metaAndAssetCtxs` 必须作为一次请求解析，因为 `universe` 与 `assetCtxs` 只按数组下标对齐。拆成两次请求会在上架或下架期间产生静默错配。

## 2. Schema 版本

当前 `SCHEMA_VERSION = 18`。启动时优先要求完全匹配；从 v15 起允许轻量原地迁移（`CREATE TABLE IF NOT EXISTS` 只新增表，不改既有表结构：v16 加联合优化明细表，v17 加正股日 K 与休市偏离任务表，v18 加休市参数优化任务表），更旧版本仍拒绝启动并要求显式重建。

5m candle 已是独立的当前表结构：

```text
PRIMARY KEY (symbol, timestamp)
INDEX candles_symbol_time_idx (symbol, timestamp)
```

不存在其他周期的兼容行或 `interval` 兼容列；1d candle 始终写入独立 `daily_candles`。

## 3. 市场快照

### `markets`

保存合约元数据：`symbol`、市场类型、数量精度、最大杠杆、保证金表、下架和 only-isolated 状态。

### `market_snapshots`

保存一次市场快照的时间、来源、universe hash、全量市场数和实际排行数量。

### `asset_context_snapshots`

按 `(snapshot_id, symbol)` 保存 `markPx`、`midPx`、oracle、当前 funding、open interest、`dayNtlVlm` 和 `impactPxs` 等实时上下文。历史 impact 深度只能从项目开始持续采集，不能由 candle 重建。

### `market_rankings`

按快照保存 `dayNtlVlm` Top 50 的 symbol、rank、mark price 和 impact spread。rank 只表示排序，不代表已经通过执行成本检查。

## 4. 5m Candles

### `candles`

| 字段 | 说明 |
| --- | --- |
| `symbol` | Hyperliquid 合约名 |
| `timestamp` | bar 开始时间，UTC 毫秒 |
| `close_timestamp` | bar 结束时间，用于排除未收盘 bar |
| `open/high/low/close` | OHLC |
| `volume` | 基础资产成交量 |
| `estimated_notional_volume` | `volume * (high + low + close) / 3` 的估算名义成交额 |
| `source` | 默认 `hyperliquid-candle` |

写入使用 `(symbol, timestamp)` 幂等 upsert。查询区间统一为 `[startTime, endTime)`，并按 `close_timestamp <= dataCutoff` 排除形成中的 bar。

研究、信号与交易的 Hyperliquid candle 请求固定使用 `5m`。官方只保留最近 5000 根，回补器一次请求该窗口并复用 upsert；请求更早时间不会得到额外历史。

## 5. Daily Candles 与 as-of 成交额

### `daily_candles`

`daily_candles` 按 `(symbol, timestamp)` 保存 Hyperliquid `interval = '1d'` 的 UTC 自然日 OHLCV。日 K 与 `candles` 分表，避免市场池排名数据进入 5m 覆盖率、研究和交易时间轴。

每个 UTC 00:00 决策点只读取前一个完整 UTC 日的行，并使用：

```text
estimated_notional_volume = volume * (high + low + close) / 3
```

按估算成交额降序、symbol 升序确定 Top 50。形成中的当日日 K 不可进入排名；该结果是日 K 派生估算值，不等同于实时 API 的滚动 `dayNtlVlm`。动态回补先为全量已知市场下载日 K，再只为各日 Top 50 的并集下载 5m。

## 6. Funding

### `funding_rates`

按 `(symbol, timestamp)` 保存逐小时 `funding_rate`。Hyperliquid 返回时间可能有毫秒抖动，写入时归一到 UTC 小时桶并合并同小时观测。

5m candle 不改变资金费率结算频率：回测和 Paper Trading 只在 UTC 整点处理一次。双腿任一小时样本缺失时不回填当前值，也不推进该持仓的 `funding_settled_through`。

## 6.1 正股日 K

### `stock_daily_candles`

```text
PRIMARY KEY (ticker, trade_date)
INDEX stock_daily_candles_date_idx (trade_date, ticker)
```

来源是腾讯美股 `usfqkline`（前复权），按**美东交易日**存储，不做 UTC 对齐——休市段的边界由交易日 + 美东时钟决定，与 `daily_candles` 的 UTC 自然日是两套口径，必须分表。`quote_code` 记录该 ticker 使用的接口代码（`usNVDA.OQ` / `usIBM.N`），便于回溯映射来源。

常规时段尚未收盘时最后一根仍在变动，回补阶段直接跳过不落库；收盘之后再次回补会补上（upsert 幂等）。

这张表同时充当**美股交易日历**：出现过的日期即交易日，周末与假日自然缺失。

## 7. 研究与回测运行

### `research_runs` / `backtest_runs`
两张表保存异步任务的 `status`、`progress`、`stage`、`error`、配置 JSON、结果 JSON、`data_cutoff`、`dataset_version`、`strategy_version` 和 cache key。`latest` API 只返回最近一次 completed 且结果非空的任务，运行中或失败任务不会遮蔽上一次成功结果。

研究结果 JSON 包含：

- Top 50 中的无序组合数 `C(N,2)`；
- pair axis 建成/排除数量与共同样本诊断；
- 每 fold 的 `C(N,2) * 2 * maxLagBars` 假设和统计漏斗；
- 连续评分排行、`validated/provisional/observed` 状态、方向和插值 lag；
- 数据、策略、特征引擎、趋势版本和随机种子。

### `optimization_runs` 相关表

`optimization_runs`、`optimization_trials` 和 `optimization_sensitivity` 保存交易-only 与联合寻优任务、试验结果、缓存命中和逐轴敏感度。

联合模式额外使用：

- `optimization_research_candidates`：研究候选配置、廉价分/稳健分、配对摘要与淘汰原因；
- `optimization_fold_results`：候选 × trial × fold 的验证指标；
- `optimization_cost_scenarios`：0/2/5 bps 成本压力结果。

worker 不共享 `DatabaseSync` 句柄，结果由主线程落库。服务重启时遗留 `running` 任务会被明确标记失败，不自动半截恢复。

## 8. 动态 Walk-Forward

`walk_forward_backtest_runs`、`daily_market_universes` 和 `daily_pair_rankings` 保存：

- 每个决策时点的 as-of 市场池、来源和覆盖率；
- 当日研究 run 与 Top-N selection 的生效区间；
- 交易所对应的 selection id、rank、research run 和 universe id；
- `walk_forward_backtest_runs.result_json` 中的完整动态组合结果，包括权益、交易、信号评估/触发/跳过/开平仓计数和 selection 归因。

selection 只能在 `effectiveFrom` 之后开仓，不能把后来发现的配对回填到更早 bar。

## 9. Paper Trading

- `paper_accounts`：现金、权益累计项、状态和配置。
- `paper_positions`：一行保存一个配对的两腿、保证金、funding 水位和 sigma TP/SL。
- `paper_orders`：`(account_id, bar_timestamp, pair_key)` 唯一，保证同一 5m bar 幂等。
- `paper_trades`：开平仓、两腿价格、手续费、滑点、funding、PnL 和退出原因。
- `paper_equity_snapshots`：每个已评估 5m bar 的账户权益。

服务重启后账户和开放持仓从 SQLite 恢复；没有账户时调度器不会创建订单状态。

## 9.1 休市偏离

### `offhours_runs`

`request_json` / `result_json.config` 会保存休市窗口以及组合调度参数：截面 `maxPositions`、
账户级 `grossNotionalPct`、`takeProfit`、`stopLoss`、`maxHoldBars`。结果还包含组合实际峰值持仓和预留毛敞口，旧策略版本不会由 `latest` 恢复。

请求配置、阶段（`stock_backfill` / `candle_backfill` / `analysis`）、进度、警告和完整结果 JSON 一起持久化。结果里包含逐段统计、成交明细、两条权益曲线（含对冲与不含对冲）以及 `datasetVersion`。

`GET /api/offhours/runs/latest` 只返回 `status = completed` 且结果非空的任务，运行中或失败的任务不会覆盖最近一次可恢复结果。进程重启后遗留的 `queued` / `running` 任务不会自动续跑，启动时直接标记失败，避免前端一直空轮询。

### `offhours_optimization_runs`

休市策略参数优化任务独立保存：`request_json` 保存窗口、预算、启用的参数轴和成本压力场景；`result_json` 保存滚动验证折、独立测试窗、Top trials、敏感度与推荐配置。优化使用与 `offhours_runs` 相同的数据回补和交易状态机，但不会覆盖普通分析结果。`GET /api/offhours/optimization/runs/latest` 仅返回最近一次完整优化结果。

`datasetVersion` 覆盖窗口区间、窗口口径、参照价口径、交易日列表以及每个标的的 bar 数与首尾时间——数据或口径任一变化都会得到不同版本。

参数优化任务的状态也会持久化到 `offhours_optimization_runs`：`queued` / `running` / `completed` / `failed` / `cancelled` 均保留，超时统一记为 `failed`，用户取消记为 `cancelled`；后续不会用迟到的 Worker 结果覆盖终态。服务重启时遗留的运行中任务直接失败，避免页面永久轮询。

## 10. 覆盖率与可复现性

`GET /api/data/coverage` 按 5m 自然网格检查每个 symbol 的缺口、首尾时间和已收盘 bar。数据完整时根据明确排序后的行生成 `datasetVersion`；数据、截止时间或算法版本变化都会隔离缓存。

每次正式研究和回测至少记录：

- `dataCutoff`
- `datasetVersion`
- `strategyVersion`
- `featureEngineVersion`
- `trendConfigVersion`
- 完整配置和随机种子

所有数据库时间使用 UTC 毫秒，展示层再转换为本地时区。

## 11. 并发约束

SQLite 连接使用 WAL、`synchronous = NORMAL`、外键和 busy timeout。写事务使用 `BEGIN IMMEDIATE`，避免多写者从读事务升级时直接触发 `SQLITE_BUSY`。worker thread 必须创建自己的数据库连接或只接收可序列化数据，不能跨线程传递 `node:sqlite` 句柄。
