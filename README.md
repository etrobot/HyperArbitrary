# HyperArbitrary

HyperArbitrary 是一个面向 Hyperliquid 永续合约的研究终端，围绕流动性达标的市场完成：

```text
Hyperliquid 市场快照
  -> 成交额 Top 50（Markets Volume Rankings）
  -> Lead-Lag 配对发现与评分
  -> 双腿配对交易回测
  -> 模拟交易（Paper Trading）
  -> 参数寻优

Hyperliquid 股票代币（HIP-3 `xyz:`）
  -> 美股休市段切分
  -> 对正股收盘价的偏离与波动率统计
  -> 核心仓 + 动态对冲的双向策略回测
```

这是独立于 `usArbitrary` 和 `open-alpha-arena` 的项目。它复用 `usArbitrary` 的研究终端视觉风格和回测设计，但不共享两个项目的数据库、账户或交易状态。

## 当前状态

当前已完成 5m 行情获取、成交额研究池、历史 K 线/资金费率回补、无序 Lead-Lag 研究、静态与动态双腿回测、模拟交易、参数寻优及研究终端前端。模拟交易包含独立账本、双腿持仓、逐小时 funding 结算、强平机制和跳过日志，不连接实盘账户，也不向 Hyperliquid 下单。

已交付能力：

- 通过 Hyperliquid Info API 的 `metaAndAssetCtxs` 单次请求获取永续合约元数据和实时上下文。
- 按 `dayNtlVlm` 排出成交额 Top 50，impact、funding 和 only-isolated 属性作为研究与执行特征保留。
- 在 Top 50 中研究 `C(N,2)` 个无序组合，扫描正负 lag 后推断 leader/follower，并为所有具备共同样本的组合输出连续评分排行。
- 使用严格 as-of 市场池和 walk-forward selection 进行双腿配对交易回测。
- 模拟交易（Paper Trading）：每根已收盘 5m bar 自动评估冲击信号，按实时 `impactPxs` 模拟成交；funding 仍只在 UTC 整点逐小时计提。
- 休市偏离（Off-Hours Deviation）：按美东交易日历切出美股休市段，统计 Hyperliquid 股票代币对正股收盘价的偏离路径与波动率，并回测「核心仓 + 动态对冲」的双向策略，同时给出完全不对冲的影子对照。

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

- 前端：`http://127.0.0.1:5180`
- API：`http://127.0.0.1:8000`

其他命令：

```bash
npm run typecheck  # 前端 + 后端两份 TypeScript 配置
npm test           # 回归测试 + typecheck
npm run build      # 构建前端
npm run build:api  # 构建后端到 dist-server
npm start          # 运行构建后的后端
npm run snapshot   # 采集市场与资产上下文快照
npm run backfill                    # 回补当前 5m 可用窗口（默认 17 天）
npm run backfill -- BTC ETH         # 只回补指定合约（默认 17 天）
npm run backfill -- --days 7        # 整个研究池回补 7 天
npm run backfill:daily              # 为全部已知市场单独回补日 K（默认 17 天）
npm run backfill:stocks             # 回补休市偏离用的正股日 K（腾讯美股接口，默认 90 根）
npm run backfill:stocks -- NVDA TSLA --days 320
```

正式数据回补、研究和回测均使用异步 runs API。回补通过 `POST /api/data/backfill/runs` 创建任务，研究通过 `POST /api/research/runs`，回测通过 `POST /api/backtest/runs`；调用方轮询对应任务资源获取进度和结果。研究和回测启动前会检查每个标的已收盘 bar 数量与最新 bar 新鲜度，`backfill:false` 会严格跳过采集；回补后仍不达标时返回带逐标的 readiness 明细的 422。旧同步接口不做兼容，必要时可清理旧任务结果并重新采集数据。

研究和回测任务会把请求配置、版本信息、进度、状态以及完整结果 JSON 持久化到 `data/hyperarbitrary.db`。服务或浏览器重启后，可通过 `GET /api/research/runs/latest` 与 `GET /api/backtest/runs/latest` 读取最近一次已完成结果；前端启动时会自动恢复这两类结果。动态 walk-forward 回测同样从 `GET /api/walk-forward-backtest/runs/latest` 恢复最近任务和已完成结果。运行中、失败或结果不完整的任务不会覆盖最近一次可恢复的成功结果。

## 休市偏离（Off-Hours Deviation）

Hyperliquid 的 HIP-3 股票代币 24/7 交易，正股每天只交易 6.5 小时。收盘后正股价格被冻结在收盘价上，代币仍在动——这一页把两者的偏离量化出来，并回测能否交易它。

数据链路：正股日 K（腾讯美股 `usfqkline`）提供参照收盘价与交易日历，Hyperliquid 5m bar 提供休市期间的价格路径，`funding_rates` 提供逐小时资金费。交易日历直接由日 K 里出现过的日期推出，假日与周末自动合并成一段长休市。

交易窗口可按美东时间自定义起止参数（5 分钟粒度），起点属于前一交易日、终点属于下一交易日，因此可覆盖任意盘后与盘前区间。界面保留 `full`（16:00 → 次日 09:30 ET）与 `core_night`（20:00 → 次日 04:00 ET）两个快捷预设；盘前盘后正股仍在交易，此时的偏离未必是错价。

每段都过一道参照价护栏：HL 在收盘时刻的价格必须贴合正股收盘价（默认 2% 以内），否则判定为复权错配或数据异常，整段排除。护栏取 15:55–16:00 那根已收线的 bar，而不是横跨收盘钟声的那根——财报常在 16:00–16:05 落地，用后者会把正常的盘后跳空误判成错配。

31 个标的只作为候选池：每根 5m bar 按扣除退出阈值和往返成本后的绝对偏离边际做截面评分，只选择 Top-N 建仓，并共享账户级毛名义敞口预算。持仓有独立止盈、止损和最长持有周期；仍未退出的仓位在配置窗口结束时兜底强平。价格每反向移动一个步长加一层对冲、正向移动则减对冲；同一套入场信号还会跑一遍完全不对冲的影子组合。

标的是一张写死的美股大盘股映射表（31 个，`shared/constants.ts` 的 `OFFHOURS_SYMBOL_MAP`）；`xyz:GOLD` / `xyz:JP225` / `xyz:CXMT` 这类没有美股对应或非美股时段的代币不在其列。

API：`GET /api/offhours/symbols` 给出标的清单与本地数据就绪度，`POST /api/offhours/runs` 创建异步任务（会先自动回补正股日 K 与 5m 行情），`GET /api/offhours/runs/latest` 恢复最近一次完成结果。

**样本限制**：官方 `candleSnapshot` 只保留最近 5000 根 5m bar，因此可回测的休市段只有约 13–15 个。结果里会带显式警告，不要把它当作统计显著的结论。详见 `docs/STRATEGY.md` 第 10 节。

## 目录结构

```text
backend/src/
  api/                 HTTP API
  backtest/            回测、绩效、趋势和寻优
  db/                  SQLite 客户端与 schema
  offhours/            休市日历、偏离统计与核心仓+对冲策略
  repositories/        数据访问层
  services/            Hyperliquid、正股行情、数据采集和模拟交易
frontend/src/
  components/          市场、配对、回测、休市偏离和模拟交易界面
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

实时排行使用 `dayNtlVlm`、`markPx`、`funding`、`openInterest` 和 `impactPxs`。研究与历史回测固定使用 5 分钟 K 线，采用下一根 bar 的可成交价格、双边 taker 手续费（默认 0.045%）和逐小时资金费率；历史不存在可重建的 impact 深度，因此不伪造历史盘口滑点。Paper Trading 才按实时 impact 深度单独计入滑点。

Lead-Lag 研究和组合回测共享基于 `nodejs-polars` 构建的 `MarketFrame`：K 线先一次性 pivot 成 open/close 宽表，funding 按相同时间轴对齐，再生成收益率、有效性 mask 与回测上下文。列式数据准备由 Polars 完成；有状态的交易撮合、仓位和权益会计仍由 TypeScript 状态机执行。

Candle API 只提供最近 5000 根，不能通过请求更早的 `startTime` 翻页；未收盘 bar 必须剔除。`5m` K 线写入 `candles`，用于研究、信号与交易；`1d` K 线写入独立的 `daily_candles`，用于每日市场池排名。历史 funding 通过 `fundingHistory` 端点按返回时间向前分页，不用当前值回填；原始时间的毫秒级抖动会在写入时归一到 UTC 小时桶后与 candle 对齐。历史 open interest 与 impact 价差无法重建，只有本项目开始采集之后的数据。

回补是增量且幂等的：5m candles、daily candles 与 funding 分开检查已有数据，只有窗口完整且最新 bar 足够新时才跳过；不会把本地最早一根记录猜成上市时间。动态市场池先为全量已知市场回补轻量日 K，冻结各决策日 Top 50 后，只为曾入选的市场回补 5m；selection 冻结后才为实际入选标的补 funding。`GET /api/data/coverage` 按 5m 自然网格检查中间缺口并生成 `datasetVersion`。`candlesSaved` / `dailyCandlesSaved` / `fundingSaved` 是写入（含 upsert 覆盖）的行数，不等于净新增行数。

Hyperliquid Info API 按返回条数计权重。后端使用全局 1200 权重/分钟的令牌桶，为 candle/funding 请求预留不同权重；收到 `429` 时遵守 `Retry-After` 并退避重试。官方 5m 数据只保留最近约 17 天，因此默认滚动回测使用 7 天交易区间 + 10 天研究预热；需要更长窗口时必须接入本地持续采集的数据。

静态研究以当前成交额 Top 50 固定回溯，仍有幸存者偏差。动态 walk-forward 则在每个 UTC 00:00 决策点读取前一个完整 UTC 日的独立日 K，以 `volume * (high + low + close) / 3` 估算日成交额、排序得到 as-of Top 50，并持久化每日 universe 与 selection 归因。该值不是官方滚动 `dayNtlVlm`。

Lead-Lag 候选规模是 `C(N,2)`；每个组合内部扫描两个方向，因此每 fold 的统计假设数为 `C(N,2) * 2 * maxLagBars`。BH-FDR、置换检验和样本外验证形成 `validated/provisional/observed` 状态，但不会删除已经具备共同样本的连续评分候选。评分只表示历史统计关系，不代表因果关系，也不构成投资建议。

研究 readiness 会按本次滚动配置检查 lookback、共同样本、lag、validation 和 rolling step 所需的完整上下文；不足的 Top 50 标的会明确列入 readiness 淘汰项，不会静默把请求的多 folds 降级。

## 相关项目

- `../usArbitrary`：视觉风格、趋势判定、组合回测和寻优设计参考。
- `../open-alpha-arena`：Hyperliquid 接入和市场数据实现参考；不复用其纸交易账户状态。

## 当前算法版本

- 研究：`lead-lag-research-v8-5m-daily-rolling-score`
- 组合回测：`lead-lag-portfolio-v11-5m-daily-score-topk`
- 趋势：`trend-5m-v2`
- 数据库 schema：v18

实现与验收细节见 [策略说明](docs/STRATEGY.md)、[数据模型](docs/DATA_MODEL.md) 和 [研究与回测参数联合优化](docs/backtest_optimize_function.md)。正式入口均为异步 runs API，任务结果包含 cutoff、数据集版本、策略版本、特征引擎版本和趋势配置版本；当前开发命名空间为 `hyperarbitrary.v16`，旧命名空间/旧策略结果不会恢复或命中。

休市策略页面还提供独立的参数优化闭环：`POST /api/offhours/optimization/runs` 按 `quick / standard / deep` 预算在时间验证折上搜索开仓/平仓偏离、截面 Top-N、组合毛敞口、止盈止损、最长持有和动态对冲参数；最后一段只作样本外测试，并输出 0 / 2 / 5 bps 成本压力、逐轴敏感度和推荐配置。优化任务与普通休市分析分开持久化，可取消、超时失败，页面刷新后会恢复运行状态；应用推荐配置后需点击 RUN ANALYSIS 重新生成正式结果。
