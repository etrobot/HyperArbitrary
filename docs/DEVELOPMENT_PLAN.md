# HyperArbitrary 开发计划

## 1. 项目目标

HyperArbitrary 是独立的 Hyperliquid 永续合约研究工作台，首版完成以下闭环：

```text
市场上下文采集 -> 流动性过滤研究池 -> Lead-Lag 配对评分
                                        -> 双腿回测
                                        -> 参数寻优
                                        -> 模拟交易
```

项目复用 `usArbitrary` 的研究终端视觉和组合回测设计，但不复用其美股数据，也不接入 `open-alpha-arena` 的账户和交易表。

## 2. 技术约束

- 全部业务代码使用 TypeScript。
- 数据变换使用 `nodejs-polars`，不引入 Python，与 `usArbitrary` 保持一致。
- Hyperliquid 数据只使用官方 Info/Candle API，不依赖 OAA 的运行时状态。
- Node.js 版本为 `23.4+`。`node:sqlite` 在 22.5 到 23.3 之间需要 `--experimental-sqlite` 启动参数，23.4 起默认启用；声明 `>=22.5` 而不带该参数会直接启动失败。
- 回测和模拟交易使用独立账本，不能写入 OAA 数据库。
- 回测默认使用 1 小时 bar；所有窗口均以 bar 数表达，年化因子默认 `8760`。
- 前后端 TypeScript 配置分离：前端 `Bundler` 解析，后端 `NodeNext` 解析。用同一份配置检查两侧会让 `typecheck` 通过而 `build:api` 失败。

## 3. 分阶段交付

### Phase 0：工程初始化

- 配置 TypeScript、Vite、Express、SQLite 和测试脚本。
- 建立共享类型、错误处理、日志和环境变量读取。
- 建立 `schema_meta` 版本机制与 WAL 并发 PRAGMA。
- 复制并改造 `usArbitrary` 的研究终端基础样式。
- 验收：`npm install` 无 peer 冲突；`npm run typecheck` 前后端均通过；空应用可启动；`/api/health` 返回服务版本、schema 版本、数据库路径和最近快照时间。

### Phase 1：Hyperliquid 市场数据

- 实现**单次** `metaAndAssetCtxs` 请求，同时取得 universe 与实时上下文，按下标对齐（不再单独请求 `meta`）。
- 解析并落库 `markPx`、`midPx`、`oraclePx`、`prevDayPx`、`funding`、`premium`、`openInterest`、`dayNtlVlm`、`dayBaseVlm`、`impactPxs`。
- 过滤已下架、仅逐仓、成交额低于门槛、impact 价差过宽的合约，得到研究池；名次只用于排序。
- 实现 Candle API 向历史方向分页回补 1h OHLCV，单页上限 5000，剔除未收盘 bar。
- 实现 `fundingHistory` 回补，按小时落库。
- 保存市场与资产上下文快照。
- 验收：`Markets Volume Rankings` 显示研究池及 `universeCount` / `eligibleCount`；数据刷新失败时保留上一份快照并展示状态；回补脚本重复执行不产生重复 bar。

### Phase 2：Lead-Lag 发现与排行

- 对研究池成员构造共同时间轴和对数收益。
- 按 `STRATEGY.md` 第 3 节的分支口径处理 BTC 残差化，记录 `return_basis`。
- 双向搜索 1 到 `maxLagBars` 的局部领先关系。
- 计算同步相关、错位相关、Lag Edge、方向命中率、形态相似度、复现次数和 Lag 稳定性。
- 实现 BH-FDR 校正与块自助/相位随机化置换检验，落库假设总数与 p 值。
- 用训练窗口发现配对，用验证窗口计算样本外质量。
- 输出配对基础分、执行分、总分、信号方向和可解释指标。
- 验收：合成序列能够恢复预设 Lag；同步相关但没有时间差优势的序列不会入选；**纯随机序列在默认 FDR 门槛下产出的配对数接近 0**；`leader = BTC` 的配对不因残差化口径获得系统性 Lag Edge 优势。

### Phase 3：双腿回测引擎

- 抽象 `BacktestSignal`、`PriceHistory` 和 `PairPosition` 契约。
- 复用 `usArbitrary` 的组合资金、仓位上限、超时和回撤计算。
- 采用下一根 bar 开盘或可配置成交价，禁止使用信号产生后的数据。
- 实现与 `lag` 绑定的响应窗口与 `maxHoldBars = clamp(2 * lag, 4, 24)`。
- 实现波动率标定的止盈止损与成本地板约束。
- 计入双边 taker fee、逐小时 funding 和基于 `impactPxs` 的滑点。
- 输出净值、风险指标、状态分解、配对贡献和逐笔双腿成交。
- 验收：无未来数据测试、费用单元测试、逐小时 funding 累加测试、空数据和缺失 bar 边界测试通过。

### Phase 4：回测接口与界面

- 增加回测任务、结果缓存和任务状态查询。
- 实现回测参数面板、净值图、回撤图、配对排行、状态绩效和交易明细。
- 界面需展示研究池规模、被过滤市场数与过滤原因，避免误以为始终是 50 个市场。
- 复用 `usArbitrary` 的暗色紧凑布局、表格密度和详情抽屉。
- 验收：同一数据与配置重复请求命中缓存，任务错误不会生成部分结果。

### Phase 5：参数寻优

- 移植坐标下降和样本内/样本外评估框架。
- 优化冲击阈值、Lag 窗口、止盈止损系数、最大持仓、趋势过滤和风险上限。
- 使用 `worker_threads` 执行长任务，避免阻塞 API；每个 worker 自建 SQLite 只读连接，结果由主线程落库。
- 输出邻域稳健性、参数敏感度和样本外衰减警告。
- 验收：寻优过程不改写行情表；同一随机种子与配置可复现同一组最优参数。

### Phase 6：模拟交易

- 增加独立 paper account、orders、positions、trades 和 equity snapshots。
- 按小时刷新行情和研究池，生成信号并模拟双腿成交。
- 实现 funding、止盈止损、超时、保证金和模拟强平检查。
- 研究池成员变化时，已持仓配对按原规则平仓，不因掉出研究池而立即强平。
- 验收：模拟交易与回测使用同一信号和成本模型；同一 bar 重复执行小时任务不产生第二笔订单（由唯一约束保证）；服务重启后账户状态可恢复。

## 4. 测试与质量门槛

- `npm run typecheck` 必须通过（前端与后端两份配置）。
- `npm test` 覆盖数据解析、研究池过滤、Lead-Lag 合成样本、随机序列假阳性率、无未来数据、费用、逐小时 funding、仓位和模拟交易幂等性。
- 使用固定 fixture 做结果回归，不用线上实时数据作为唯一测试依据。
- 每次回测保存配置、数据截止时间、市场池版本和算法版本，保证结果可复现。

## 5. 首版不包含

- Hyperliquid 实盘下单。
- OAA AI 账户同步或跨项目账户共享。
- 当前研究池之前的完整历史成员重建（需要持续快照后再实现）。
- 历史 open interest 与 impact 价差的回溯重建（API 不提供）。
- 5 分钟级别生产交易策略。

## 6. 已知设计张力

- **研究池太小。** 在默认流动性门槛下只有个位数到二十几个市场，有序配对数量在几十到几百之间。样本外证据积累缓慢，且放宽门槛换取样本量会同时抬高交易成本。首版接受小池，通过 FDR 与置换检验控制假阳性，而不是靠扩大池子凑样本。
- **窗口长度非平稳。** 720 bar 是默认起点而非结论，需要通过滚动重估与样本外衰减监控持续校准。
- **幸存者偏差。** 首版研究池按当前流动性筛选后固定回溯，直到快照积累足够才能切换为历史时点动态池。
