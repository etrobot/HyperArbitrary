# HyperArbitrary 策略说明

## 1. 研究范围

研究对象是 Hyperliquid 永续合约。标准研究使用单次 `metaAndAssetCtxs` 快照中按 `dayNtlVlm` 排序的 Top 50；动态 walk-forward 在每个 UTC 00:00 决策时点使用前一个完整 UTC 日的独立 1d candle 估算名义成交额，并按估算值重建当日 Top 50。

- 排除已下架合约；实际不足 50 个时按可用数量运行。
- 研究入口不再用成交额门槛或 impact spread 提前缩小 Top 50。
- `onlyIsolated`、funding、impact spread 和成交额仍作为执行与风险特征保留。
- 动态回测默认 `fallbackPolicy = strict`，不能用未来快照或当前排行回填历史市场池。

## 2. 时间粒度与默认窗口

- 主 candle 周期：5m，即每小时 12 根、每天 288 根。
- 默认研究回看：2016 根，等于 7 天。
- 默认最大 lag：72 根，等于 6 小时。
- 默认最小共同样本：864 根，等于 3 天。
- 默认滚动验证：3 folds；默认前推步长 288 根，等于 1 天。三折上下文为 `lookback + 2 * rollStep`，即 2592 根，再加 lag/验证缓冲约 2664 根。
- 最小验证样本：144 根，等于 12 小时。
- funding 仍按 UTC 整点逐小时结算，不会因 5m 评估而每小时重复计提十二次。

所有配置字段都以 bar 数保存，展示层再换算为分钟或小时。Hyperliquid 官方 5m candle 只提供最近 5000 根，因此默认窗口保持在该上限内；本地持续采集足够历史后可显式扩大配置。研究截止时间必须落在已收盘 bar 边界，任何 `dataCutoff` 之后的数据都不可进入研究、选池或回测。

## 3. 无序组合与方向推断

对每个标的独立计算原始对数收益：

```text
r_symbol(t) = ln(close(t) / close(t - 1))
```

BTC 与其他标的完全同权，不是默认因子，也不会参与第三方配对的样本筛选或残差化。

研究候选是无序组合 `{A, B}`：

```text
pairCombinationCount = C(N, 2) = N * (N - 1) / 2
```

20 个完整标的是 190 个组合，50 个完整标的是 1225 个组合。每个组合只构造一次 pair-local 时间轴，只保留 A、B 都有连续有效收益的已收盘时间点。算法随后扫描正负 lag：

- 正 lag 表示 A 领先 B；
- 负 lag 表示 B 领先 A；
- 扫描结果决定 `leader`、`follower` 和 `relationSign`；
- 同一个 `{A, B}` 不会以 A→B、B→A 两行重复进入排行。

统计假设仍包含两个可能方向，因此单 fold 的最大假设数为：

```text
C(N, 2) * 2 * maxLagBars
```

Top 50、默认 `maxLagBars = 72` 时为 176,400 个方向/lag 假设。

## 4. FFT 互相关与 lag 估计

收益序列先中心化和标准化。长序列或较大 lag 范围使用 FFT 一次计算完整的有符号互相关，再对峰值相邻点做抛物线插值，得到小数 bar 的 `lagEstimateBars`。候选峰附近仍由原精确统计核复算，保证 FFT 路径与逐 lag 路径的相关、Lag Edge 和 p-value 口径一致。

核心指标：

```text
laggedCorrelation = corr(leader(t - lag), follower(t))
synchronousCorrelation = corr(leader(t), follower(t))
lagEdge = abs(laggedCorrelation) - abs(synchronousCorrelation)
```

## 5. 连续评分与统计状态

只要无序组合具备足够共同样本，就必须得到有限分数并参与排序。BH-FDR、置换检验和样本外验证用于描述置信度，不再作为“是/否”开关清空排行榜。

状态含义：

- `validated`：达到跨折统计确认；
- `provisional`：部分 fold 通过，但尚未达到严格确认；
- `observed`：已有可比较分数，但统计证据较弱。

排序先按连续 `score`，再用统计状态、验证表现和稳定性做确定性 tie-break。`rankedCandidateCount` 记录全部成功评分的无序组合；`maxPairs` 只是结果输出上限，不改变已经扫描和评分的组合数。

滚动研究严格分离 training、validation 和 test，并优先为每个组合保留 `minOverlapBars + maxLagBars` 的训练段。短窗口会按目标比例缩小 validation/test；验证样本不足时状态降为 `observed`，训练指标不得冒充验证结果，也不能因此清空评分排行。结果同时记录 lag 稳定性、方向一致性、selection rate、FDR/置换通过 fold 数和测试窗 Lag Edge。

## 6. 信号与配对仓位

当 leader 的最新已收盘 5m 收益超过滚动波动阈值时生成冲击信号：

- 正向关系：做多 follower、做空 leader；
- 反向关系：做空 follower、做多 leader；
- 两腿按 beta 和美元名义价值配比；任一腿不可成交时整组跳过。

信号在判定 bar 之后的下一根 5m bar 才能成交。自动持有期保持真实时间尺度：

```text
maxHoldBars = clamp(2 * lagBars, 48, 288)
```

即默认最短 4 小时、最长 24 小时。止盈止损按 beta 中性价差波动率标定：

```text
takeProfit = k_tp * sigma_spread * sqrt(maxHoldBars)
stopLoss   = k_sl * sigma_spread * sqrt(maxHoldBars)
```

## 7. 回测与 Paper Trading

- 每根 5m bar 先平仓、再处理上一根 bar 形成并在本 bar 待成交的开仓意图。
- 入场 bar 的收盘计作第 1 根持仓 bar；退出时间记在触发 bar 的收盘边界，`heldBars` 按真实 5m 时间差计算。
- 下一根 bar 必须与信号 bar 严格相邻；遇到行情缺口时不把旧信号延迟到缺口后成交。
- 同一配对持仓期间不得重复开仓；同一标的跨配对按净名义敞口限制。
- 静态回测使用请求中的配对集合；动态回测只在 selection 的 `effectiveFrom` 之后使用该日排名。
- 回测按下一根 5m bar 的可成交价格和双边 taker 手续费记账。历史没有可重建的 `impactPxs`，不会伪造历史盘口滑点。
- Paper Trading 每 5 分钟评估一次，使用实时 impact bid/ask 模拟两腿成交。
- funding 仅在双方对应 UTC 小时样本都存在时结算；缺失小时不回填，也不推进结算水位。
- 账户权益统一为自由现金 + 已占保证金 + 未实现盈亏；维持保证金不足时模拟强平。

## 8. 动态市场池审计

每个决策日持久化：

- 市场池来源、Top 50 symbols、估算成交额和覆盖率；
- `pairCombinationCount`、成功建轴数、共同样本排除数和样例；
- 全部统计假设与各检验漏斗；
- 每日 selection、研究 run、有效区间和最终交易归因；
- 信号评估、触发、跳过、开仓和闭仓计数。

因此“无交易”必须能区分为市场数据不足、pair axis 不足、信号未触发、成本地板、仓位限制或保证金不足，不能笼统解释为“没有 Lead-Lag 数据”。

## 9. 研究与回测参数联合优化

回测页支持 `joint` 模式：外层搜索研究参数，每折只用 cutoff 前数据重新发现配对，内层在固定研究结果上搜索交易参数。推荐依据是滚动验证的稳健目标、成本压力与敏感度，最终测试窗只评估一次且不参与选择。

- 默认市场池为 as-of `daily_candle_notional`；禁止用当前 Top 50 静默回填。
- 预算档位 `quick / standard / deep` 限制研究候选与交易 trials，超出服务端上限直接拒绝。
- 目标函数权重版本化为 `joint-objective-v1`，不在前端自由搜索。
- 任务可取消、有 wall-clock 超时；服务重启后遗留 running 明确失败。
- 应用最优参数后可单独启动 walk-forward 复核，不自动同步 Paper Trading。

## 10. 休市偏离（Off-Hours Deviation）

与 Lead-Lag 完全独立的一条链路：Hyperliquid 的 HIP-3 股票代币（`xyz:NVDA` 等）24/7 交易，正股每天只交易 6.5 小时。美股收盘后正股价格冻结在收盘价上，代币继续被情绪、加密联动和薄盘口推动，产生对收盘价的偏离。这一页同时回答两件事：偏离有多大、多久回归；以及"核心仓 + 动态对冲"的双向策略能否赚钱。

### 10.1 参照价与交易日历

- 参照价默认取正股当日收盘价（腾讯美股日 K），可切到 `hl_session_close`——用 HL 自身在收盘时刻的价格当基准，消除映射误差。
- 不硬编码假日表：**日 K 里出现过的日期就是交易日**，周末与假日自动缺失，相邻两个交易日之间即一个休市段，长假自然合并成一段。
- 单个标的的脏日期不会切开整段休市：交易日历取"至少半数标的都有日 K"的日期。
- 时区换算只用 `Intl`，DST 切换周两侧都验证过。

窗口起止时间是可变参数（美东时间、5 分钟粒度）：起点属于参照价交易日，终点属于下一交易日，可按需要覆盖盘后和盘前。界面提供两个快捷预设：

| 预设 | 区间 | 特点 |
| --- | --- | --- |
| `full`（默认） | 16:00 → 次日 09:30 ET | 样本最大（隔夜 17.5h），覆盖完整盘后与盘前 |
| `core_night` | 20:00 → 次日 04:00 ET | 正股完全停牌，偏离最"纯"，每段只有 8h |

修改任一边界后配置记为 `custom`，结果保存实际的 `windowStartEt` / `windowEndEt`，而不是只保存预设名称。

### 10.2 参照价一致性护栏

每段计算 `mismatch = (HL 收盘时刻价 − 正股收盘价) / 正股收盘价`，超过 2% 判定为复权错配或数据异常，该段整体排除并在表格里显示原因。

护栏取的是**收线**的那根 bar（15:55–16:00 ET），不是横跨收盘钟声的那根：财报常在 16:00–16:05 落地，用后者会把正常的盘后跳空误判成错配。实测下来 31 个大盘股在收盘时刻的贴合度普遍优于 0.1%。

覆盖率低于 80% 的段标记 `insufficient_bars`，缺日 K 的段标记 `no_reference`，均不进入统计与回测。

### 10.3 偏离统计

逐段输出：偏离极值与峰值、增量标准差与年化波动、是否触发开仓阈值、触发后在该方向上的最大不利延伸、窗口末端的残余偏离，以及次日开盘 gap。

`残余偏离 vs 开盘 gap` 的散点是这一页最关键的图：点落在对角线上说明休市偏离在开盘被兑现（**提前定价**，无套利空间），落在横轴附近才说明是可以回归的**错价**。

### 10.4 策略：核心仓 + 动态对冲

31 个标的只是候选池，不会各自独立满仓。每根 5m bar 在全部可交易候选间计算
`score = |dev| − exitDeviation − 预估往返成本`，按分数降序选择 Top-N；已有仓位退出后，后续截面才可补入新的高分候选。所有仓位共享账户级毛名义敞口预算。

逐段独立运行，**仓位不跨配置窗口**，窗口最后一根 bar 一定兜底强制平仓。

| 环节 | 规则 |
| --- | --- |
| 开仓 | `dev ≥ +entry` 做多、`dev ≤ −entry` 做空；按截面分取 `maxPositions` 个，单仓核心名义不超过 `maxCoreNotional` |
| 组合风控 | 所有开放仓位按单仓 `maxNotional` 预留潜在对冲空间，预留总额不超过 `initialCapital × grossNotionalPct` |
| 对冲 | 相对上次对冲价每移动 `hedgeStep` 触发一次，单次为核心仓的 `hedgeFraction`，累计不超过 `核心仓 × maxHedgeRatio`，且总敞口不超过 `maxNotional` |
| 退出 | 核心仓收益触发 `takeProfit` / `stopLoss`，或持有达到 `maxHoldBars`，或 `|dev| ≤ exit`；窗口结束仍未退出则强平 |
| 成本 | 每笔计 taker 费 + `slippageBps`；净仓位按 `funding_rates` 逐小时计提 |
| 过滤 | `|funding| ≤ maxFunding`、单根 bar 名义成交额下限、`|dev| − exit ≥ minExpectedEdge + 往返成本` |

同一套信号会再跑一遍"只有核心仓、完全不对冲"的影子组合，两条权益曲线并列输出——动态对冲究竟是保护还是磨损，只有同信号对照能回答。

### 10.5 与伪代码的偏差

1. 原文 `execute_hedge` 对减仓也用剩余加仓容量做上限，容量打满时永远减不掉。实现改为：**加仓受剩余容量限制、减仓受当前对冲仓限制**。
2. 原文 `is_tradeable` 的 bid/ask 深度与 spread 过滤在历史数据里不可复原（`impactPxs` 只存在于实时快照），回测用固定 `slippageBps` 与单根 bar 名义成交额下限代偿，不做静默近似。
3. 原文定义但未使用的 `min_expected_edge` 被落实为开仓门槛：预期边际必须覆盖往返成本后仍高于该值。
4. 成交价记 bar 收盘价，滑点作为独立成本单列，因此 `grossPnl` 是纯价格变动，成本结构可逐项审计。

### 10.6 已知限制

- 官方 `candleSnapshot` 只保留最近 5000 根 5m bar，回测样本只有约 13–15 个休市段，**不具统计意义**，页面上有显式警告。
- 半日交易（感恩节次日等）仍按 16:00 收盘处理，日 K 无法区分。
- 组合以固定初始资金计算毛敞口预算，暂不随段内浮动权益动态缩放仓位；没有模拟交易所维持保证金或账户强平阶梯。
- 腾讯日 K 是前复权序列（`qfq`），窗口内若发生拆股，历史价格会与 HL 原始价错位——这正是参照价护栏要拦住的情况。

## 11. 风险与版本

- Lead-Lag 是历史统计关系，不代表因果关系。
- 当前快照固定回溯仍有幸存者偏差；动态 as-of 市场池降低但不能完全消除历史数据缺失偏差。
- 多重检验、手续费、funding、盘口深度和 API 延迟都可能显著降低实盘表现。
- 研究排名不等于可执行性，Top 50 尾部仍可能因成本和深度被交易层跳过。
- 休市偏离依赖第三方行情源（腾讯美股）作为参照价，该接口无 SLA，也不提供盘前盘后历史。

当前核心版本：

- `lead-lag-research-v8-5m-daily-rolling-score`
- `lead-lag-portfolio-v11-5m-daily-score-topk`
- `trend-5m-v2`
- `offhours-deviation-v4-cross-sectional-portfolio`
- `offhours-optimization-v1-rolling-portfolio`：休市参数优化版本；按时间滚动验证选择配置，最后一段独立测试并做 0/2/5 bps 压力测试。
- `joint-objective-v1` / 结果缓存命名空间 `hyperarbitrary.v16`

休市优化页面对应接口为 `POST /api/offhours/optimization/runs`、`GET /api/offhours/optimization/runs/latest`、`GET /api/offhours/optimization/runs/:id` 和 `POST /api/offhours/optimization/runs/:id/cancel`。优化只在验证折上选择参数，独立测试窗不参与选择；“应用推荐”只更新休市配置，不会把优化结果冒充为正式回测结果，必须再次运行分析。
