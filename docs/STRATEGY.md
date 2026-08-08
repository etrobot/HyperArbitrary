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

## 10. 风险与版本

- Lead-Lag 是历史统计关系，不代表因果关系。
- 当前快照固定回溯仍有幸存者偏差；动态 as-of 市场池降低但不能完全消除历史数据缺失偏差。
- 多重检验、手续费、funding、盘口深度和 API 延迟都可能显著降低实盘表现。
- 研究排名不等于可执行性，Top 50 尾部仍可能因成本和深度被交易层跳过。

当前核心版本：

- `lead-lag-research-v8-5m-daily-rolling-score`
- `lead-lag-portfolio-v11-5m-daily-score-topk`
- `trend-5m-v2`
- `joint-objective-v1` / 结果缓存命名空间 `hyperarbitrary.v16`
