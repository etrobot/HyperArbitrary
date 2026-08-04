# HyperArbitrary

HyperArbitrary 是一个面向 Hyperliquid 永续合约的研究终端，围绕流动性达标的市场完成：

```text
Hyperliquid 市场快照
  -> 流动性过滤研究池（Markets Volume Rankings）
  -> Lead-Lag 配对发现与评分
  -> 双腿配对交易回测
  -> 参数寻优
  -> 模拟交易
```

这是独立于 `usArbitrary` 和 `open-alpha-arena` 的项目。它复用 `usArbitrary` 的研究终端视觉风格和回测设计，但不共享两个项目的数据库、账户或交易状态。

## 当前状态

项目处于骨架阶段：Phase 0 的工程配置与 Phase 1 的市场快照链路可运行，其余模块只有目录和空占位文件，前端尚未实现（`npm run dev` 目前只有 API 侧有响应）。

首版目标：

- 通过 Hyperliquid Info API 的 `metaAndAssetCtxs` 单次请求获取永续合约元数据和实时上下文。
- 用成交额与 impact 价差门槛筛出可交易研究池，并按 `dayNtlVlm` 排序展示。
- 在研究池中发现稳定的 Lead-Lag 关系，经多重检验控制后输出配对评分排行。
- 使用严格 walk-forward 规则进行双腿配对交易回测。
- 提供独立的模拟交易账户、仓位、订单和成交记录。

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
npm run backfill   # 回补历史 K 线与 funding（实现后启用）
npm run snapshot   # 采集市场与资产上下文快照（实现后启用）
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

## 研究池口径

研究池不是简单的"成交额前 50"。名次只决定展示顺序，是否入池由绝对门槛决定：

- 排除已下架合约；
- 排除 `onlyIsolated` 合约（无法参与组合保证金）；
- 24h 名义成交额不低于 `MIN_DAY_NTL_VLM`（默认 1000 万美元）；
- impact 价差不高于 `MAX_SPREAD_BPS`（默认 8bp）。

原因是 Hyperliquid 的成交额分布极度长尾。2026-08 实测：约 230 个合约中，第 1 名日成交额约 20 亿美元，第 10 名约 1258 万，第 30 名约 199 万，第 50 名仅约 96 万；impact 价差从 BTC 的 0.2bp 到榜尾的 80bp。若直接取 Top 50，一次双腿往返的成本会接近 1%，而策略目标收益只有百分之几。

在默认门槛下，实际研究池规模通常是 **8 到 25 个市场**，`DEFAULT_MARKET_LIMIT = 50` 只是上限。门槛可通过 `.env` 调整，调整后必须重新评估成本模型。

## 数据与回测口径

实时排行使用 `dayNtlVlm`、`markPx`、`funding`、`openInterest` 和 `impactPxs`。历史回测默认使用 1 小时 K 线，采用下一根 bar 的可成交价格、双边 taker 手续费（默认 0.045%）、**逐小时**资金费率和基于 impact 深度的滑点模型。

Candle API 单次最多返回 5000 根，回补向历史方向翻页；未收盘 bar 必须剔除。历史 funding 通过 `fundingHistory` 端点重建，不用当前值回填。历史 open interest 与 impact 价差无法重建，只有本项目开始采集之后的数据。

首版以当前流动性达标的市场作为固定研究池回溯，因此结果存在幸存者偏差。项目会持续保存市场快照，后续再支持按历史时点重建研究池。

Lead-Lag 搜索规模是 `N * (N-1) * maxLagBars`，必须配合 BH-FDR 校正与置换检验，否则纯噪声也会产出大量"显著"配对。评分只表示历史统计关系，不代表因果关系，也不构成投资建议。

## 相关项目

- `../usArbitrary`：视觉风格、趋势判定、组合回测和寻优设计参考。
- `../open-alpha-arena`：Hyperliquid 接入和市场数据实现参考；不复用其纸交易账户状态。
