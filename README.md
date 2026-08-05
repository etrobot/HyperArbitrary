# HyperArbitrary

HyperArbitrary 是一个面向 Hyperliquid 永续合约的研究终端，围绕流动性达标的市场完成：

```text
Hyperliquid 市场快照
  -> 成交额 Top 50（Markets Volume Rankings）
  -> Lead-Lag 配对发现与评分
  -> 双腿配对交易回测
  -> 模拟交易（Paper Trading）
  -> 参数寻优（后续阶段）
```

这是独立于 `usArbitrary` 和 `open-alpha-arena` 的项目。它复用 `usArbitrary` 的研究终端视觉风格和回测设计，但不共享两个项目的数据库、账户或交易状态。

## 当前状态

当前已完成行情获取、成交额研究池、历史 K 线/资金费率回补、Lead-Lag 研究、双腿回测 API、模拟交易服务与调度器以及研究终端前端。模拟交易包含独立模拟账本、双腿持仓、逐小时 funding 结算、强平机制和跳过日志，不连接实盘账户，也不向 Hyperliquid 下单。

已交付能力：

- 通过 Hyperliquid Info API 的 `metaAndAssetCtxs` 单次请求获取永续合约元数据和实时上下文。
- 按 `dayNtlVlm` 排出成交额 Top 50，impact、funding 和 only-isolated 属性作为研究与执行特征保留。
- 在 Top 50 中发现稳定的 Lead-Lag 关系，经多重检验控制后输出配对评分排行。
- 使用严格 walk-forward 规则进行双腿配对交易回测。
- 模拟交易（Paper Trading）：小时调度器自动跑冲击信号，按实时 `impactPxs` 模拟成交，按 `funding_rates` 逐小时计提，权益跌破维持保证金时触发强平。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 前端 | React + TypeScript + Vite + Tailwind CSS + Recharts |
| 后端 | Node.js + TypeScript + Express |
| 数据处理 | `nodejs-polars` |
| 持久化 | SQLite（Node `node:sqlite`） |
| 数据源 | Hyperliquid Info API 与 Candle API |
| 校验 | Zod |
| 图标 | Lucide React |

Node.js 需要 `23.4+`：`node:sqlite` 在 22.5 到 23.3 之间需要 `--experimental-sqlite` 启动参数，23.4 起默认启用。

## 开发命令

```bash
npm install
npm run dev
```

默认地址：

- 前端：`http://127.0.0.1:5173`
- API：`http://127.0.0.1:8000`

其他命令：

```bash
npm run typecheck  # 前端 + 后端两份 TypeScript 配置
npm test           # 回归测试 + typecheck
npm run build      # 构建前端
npm run build:api  # 构建后端到 dist-server
npm start          # 运行构建后的后端
npm run snapshot   # 采集市场与资产上下文快照
npm run backfill            # 回补整个研究池的历史 K 线与 funding（默认 45 天）
npm run backfill -- BTC ETH # 只回补指定合约
npm run backfill -- --days 90  # 整个研究池回补 90 天
```

## 目录结构

```text
backend/src/
  api/                 HTTP API
  backtest/            回测、绩效、趋势和寻优
  db/                  SQLite 客户端与 schema
  repositories/        数据访问层
  services/            Hyperliquid、数据采集和模拟交易
frontend/src/
  components/          市场、配对、回测和模拟交易界面
shared/                前后端共享类型与常量
data/                  本地行情和运行结果数据库
scripts/               历史回补与快照任务
test/                  策略和服务回归测试
docs/                  数据模型与策略说明
```

## 研究范围口径

研究和排行统一使用当前快照中按 `dayNtlVlm` 降序排列的成交额 Top 50：

- 排除已下架合约；
- 最多取 50 个市场，市场不足 50 个时按实际数量使用；
- 不用最低成交额或 impact spread 预先缩小研究样本；
- `onlyIsolated`、impact spread、funding 和成交额仍保留在数据中，供回测成本与风控展示。

这样可以充分利用 Hyperliquid 的市场横截面。Top 50 中的尾部市场可能有更高的滑点和 funding，不能因为进入研究范围就视为可执行，回测结果必须结合成本和成交能力解释。

## 数据与回测口径

实时排行使用 `dayNtlVlm`、`markPx`、`funding`、`openInterest` 和 `impactPxs`。历史回测默认使用 1 小时 K 线，采用下一根 bar 的可成交价格、双边 taker 手续费（默认 0.045%）、**逐小时**资金费率和基于 impact 深度的滑点模型。

Candle API 单次最多返回 5000 根，回补向历史方向翻页；未收盘 bar 必须剔除。历史 funding 通过 `fundingHistory` 端点重建，不用当前值回填。历史 open interest 与 impact 价差无法重建，只有本项目开始采集之后的数据。

首版以当前成交额 Top 50 固定回溯，因此结果存在幸存者偏差。项目会持续保存市场快照，后续再支持按历史时点重建 Top 50 成员。

Lead-Lag 搜索规模是 `N * (N-1) * maxLagBars`，必须配合 BH-FDR 校正与置换检验，否则纯噪声也会产出大量"显著"配对。评分只表示历史统计关系，不代表因果关系，也不构成投资建议。

## 相关项目

- `../usArbitrary`：视觉风格、趋势判定、组合回测和寻优设计参考。
- `../open-alpha-arena`：Hyperliquid 接入和市场数据实现参考；不复用其纸交易账户状态。

## Lead-Lag 优化计划实施（docs/LEAD_LAG_OPTIMIZATION_PLAN.md）

本轮已完成的首轮最小可交付范围：

- **半年数据口径（异步）**：回补默认 210 天（180 天研究 + 30 天预热）；回补是异步增量任务（只拉缺失窗口、重复幂等），`POST /api/data/backfill/runs` 立即返回任务号，前端轮询 `GET /api/data/backfill/runs/:id` 实时展示每合约进度与累计 candles/funding，支持取消。`GET /api/data/coverage` 按 1h 自然小时网格检测中间缺口，覆盖完整后给出可复现的 `datasetVersion`。研究触发时会自动异步补齐缺失行情并展示进度，补齐完成后再进入扫描，无需逐次人工确认。
- **退化修复**：验证窗样本不足时直接淘汰候选，禁止用训练指标顶替验证指标。
- **趋势模块**：`backend/src/features/trend.ts` 提供 1h 多尺度特征、七类状态软隶属度、方向性趋势分与过滤档位；`trendCache.ts` 按 `(symbol, timestamp, version)` 缓存且无未来数据。已接入研究评分与组合回测建仓过滤。
- **严格滚动研究**：`runRollingResearch` 多折滚动前推（training 发现 -> validation 隔离检验 -> test 评估），汇总入选率、Lag 稳定性、符号一致性等稳定性特征；配置、数据截止与随机种子皆可复现。
- **多配对组合回测**：`backend/src/backtest/portfolioEngine.ts` 共享现金账户、跨配对排序、单标的净额化风控、并发持仓上限、波动率标定止盈止损与成本地板；输出折级样本外、逐配对/趋势/退出归因与警告。
- **参数寻优**：`backend/src/optimization/` 粗网格抽样 + 坐标下降 + 多起点，样本隔离（参数选择只看验证窗），输出样本内外、最差折、邻域稳健性、逐轴敏感度与 trial 缓存。寻优只搜索交易参数（`positionPct`、`maxPositions`、`signalZ`、TP/SL 倍数、持有期、成本地板、杠杆等），不搜索 FDR 与 Lead-Lag 结构参数。
- **持久化**：`optimization_runs / optimization_trials / optimization_sensitivity` 表 + `research_runs / backtest_runs` 任务语义（status/progress/version/cache_key）；`POST /api/optimization/runs`、`GET /runs/:id`、`/runs/:id/cancel`、`/runs/:id/trials`。

新增 API：`GET /api/data/coverage`、`POST /api/data/backfill/runs`、`GET /api/data/backfill/runs/:id`、`POST /api/data/backfill/runs/:id/cancel`、`POST /api/research/runs`、`GET /api/research/runs/:id`、`/runs/:id/pairs`、`POST /api/backtest/runs`、`GET /api/backtest/runs/:id`、以及上述寻优接口。

已知简化：寻优首版以主线程串行队列执行（manager 每 trial 检查取消并把进度/结果落库），尚未迁移到 `worker_threads`；趋势特征中 funding 极值依赖传入的 funding 数据，impact spread 相关项待持续采集。
