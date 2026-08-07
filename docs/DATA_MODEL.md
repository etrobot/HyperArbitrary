# HyperArbitrary 数据模型

## 1. 数据流

```text
metaAndAssetCtxs
  -> markets / market_snapshots / asset_context_snapshots / market_rankings

candleSnapshot(interval=5m)  -> candles
fundingHistory               -> funding_rates

candles + funding_rates
  -> MarketFrame / BacktestContext
  -> Lead-Lag research
  -> static portfolio backtest
  -> dynamic walk-forward backtest
  -> Paper Trading
```

`metaAndAssetCtxs` 必须作为一次请求解析，因为 `universe` 与 `assetCtxs` 只按数组下标对齐。拆成两次请求会在上架或下架期间产生静默错配。

## 2. Schema 版本

当前 `SCHEMA_VERSION = 13`。启动时会读取 `schema_meta.schema_version`，支持的旧版本按迁移顺序升级；未知或不兼容结构直接报错，不会依赖 `CREATE TABLE IF NOT EXISTS` 猜测旧表形态。

v11 的 candle 主键和索引显式包含 `interval`：

```text
PRIMARY KEY (symbol, timestamp, interval)
INDEX candles_interval_symbol_time_idx (interval, symbol, timestamp)
```

生产 candle 主路径只写入和读取 `interval = '5m'`。主键保留 `interval` 是结构保护：旧 15m/1h 数据会原样保留，但不能混入覆盖率、成交额、研究或回测。v13 同时迁移 Paper 中按 bar 保存的时长，保持真实时间尺度不变。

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
| `interval` | 主路径固定为 `5m` |
| `open/high/low/close` | OHLC |
| `volume` | 基础资产成交量 |
| `estimated_notional_volume` | `volume * (high + low + close) / 3` 的估算名义成交额 |
| `source` | 默认 `hyperliquid-candle` |

写入使用 `(symbol, timestamp, interval)` 幂等 upsert。查询区间统一为 `[startTime, endTime)`，并按 `close_timestamp <= dataCutoff` 排除形成中的 bar。

Hyperliquid candle 请求固定使用 `5m`。单次返回受 5000 根限制，回补器分页并复用 upsert，因此重复任务不会制造重复 bar。动态市场池先只回补全量候选的 candle；每日 selection 冻结后，再只为实际入选标的回补 funding。

### 24 小时 as-of 成交额

动态市场池从 `asOf - 24h` 到 `asOf` 汇总 `estimated_notional_volume`。一个标的必须恰好有 288 根不同的 5m bar 才能进入当日排行：

```text
HAVING COUNT(*) = 288
```

该检查会排除缺口和较晚上市标的。结果是 candle 派生估算值，不等同于实时 API 的 `dayNtlVlm`。

## 5. Funding

### `funding_rates`

按 `(symbol, timestamp)` 保存逐小时 `funding_rate`。Hyperliquid 返回时间可能有毫秒抖动，写入和读取均归一到 UTC 小时桶；同一小时多条旧记录会合并平均。

5m candle 不改变资金费率结算频率：回测和 Paper Trading 只在 UTC 整点处理一次。双腿任一小时样本缺失时不回填当前值，也不推进该持仓的 `funding_settled_through`。

## 6. 研究与回测运行

### `research_runs` / `backtest_runs`

两张表保存异步任务的 `status`、`progress`、`stage`、`error`、配置 JSON、结果 JSON、`data_cutoff`、`dataset_version`、`strategy_version` 和 cache key。`latest` API 只返回最近一次 completed 且结果非空的任务，运行中或失败任务不会遮蔽上一次成功结果。

研究结果 JSON 包含：

- Top 50 中的无序组合数 `C(N,2)`；
- pair axis 建成/排除数量与共同样本诊断；
- 每 fold 的 `C(N,2) * 2 * maxLagBars` 假设和统计漏斗；
- 连续评分排行、`validated/provisional/observed` 状态、方向和插值 lag；
- 数据、策略、特征引擎、趋势版本和随机种子。

### `optimization_runs` 相关表

`optimization_runs`、`optimization_trials` 和 `optimization_sensitivity` 保存寻优任务、试验结果、缓存命中和逐轴敏感度。worker 不共享 `DatabaseSync` 句柄，结果由主线程落库。

## 7. 动态 Walk-Forward

`walk_forward_backtest_runs`、`daily_market_universes` 和 `daily_pair_rankings` 保存：

- 每个决策时点的 as-of 市场池、来源和覆盖率；
- 当日研究 run 与 Top-N selection 的生效区间；
- 交易所对应的 selection id、rank、research run 和 universe id；
- `walk_forward_backtest_runs.result_json` 中的完整动态组合结果，包括权益、交易、信号评估/触发/跳过/开平仓计数和 selection 归因。

selection 只能在 `effectiveFrom` 之后开仓，不能把后来发现的配对回填到更早 bar。

## 8. Paper Trading

- `paper_accounts`：现金、权益累计项、状态和配置。
- `paper_positions`：一行保存一个配对的两腿、保证金、funding 水位和 sigma TP/SL。
- `paper_orders`：`(account_id, bar_timestamp, pair_key)` 唯一，保证同一 5m bar 幂等。
- `paper_trades`：开平仓、两腿价格、手续费、滑点、funding、PnL 和退出原因。
- `paper_equity_snapshots`：每个已评估 5m bar 的账户权益。

服务重启后账户和开放持仓从 SQLite 恢复；没有账户时调度器不会创建订单状态。

## 9. 覆盖率与可复现性

`GET /api/data/coverage` 按 5m 自然网格检查每个 symbol 的缺口、首尾时间和已收盘 bar。数据完整时根据明确排序后的行生成 `datasetVersion`；数据、截止时间或算法版本变化都会隔离缓存。

每次正式研究和回测至少记录：

- `dataCutoff`
- `datasetVersion`
- `strategyVersion`
- `featureEngineVersion`
- `trendConfigVersion`
- 完整配置和随机种子

所有数据库时间使用 UTC 毫秒，展示层再转换为本地时区。

## 10. 并发约束

SQLite 连接使用 WAL、`synchronous = NORMAL`、外键和 busy timeout。写事务使用 `BEGIN IMMEDIATE`，避免多写者从读事务升级时直接触发 `SQLITE_BUSY`。worker thread 必须创建自己的数据库连接或只接收可序列化数据，不能跨线程传递 `node:sqlite` 句柄。
