# Lead-Lag 研究与回测实现说明

## 1. 当前目标

系统在每个 as-of 市场池中研究任意两个标的的原始收益关系，并输出可比较的连续评分排行：

```text
Top 50 symbols
  -> C(N,2) unordered combinations
  -> pair-local 5m log returns
  -> signed lag scan
  -> score + validation status
  -> ranked selection
  -> static or dynamic portfolio backtest
```

BTC 只是普通候选，不是第三因子。默认路径没有 BTC 残差化，也不会用 BTC 的缺口缩小其他两腿的共同样本。

## 2. 候选规模

候选组合数：

```text
pairCombinationCount = N * (N - 1) / 2
```

方向不是候选维度。每个组合内部扫描 `-maxLagBars..-1` 和 `1..maxLagBars`，再由峰值决定 leader/follower。因此：

```text
hypothesisCount per fold = C(N,2) * 2 * maxLagBars
```

完整 Top 50 对应 1225 个评分候选；默认最大 lag 72 根时，每 fold 有 176,400 个方向/lag 统计假设。

## 3. 数据准备

- candle 周期固定为 5m。
- 每个 symbol 先独立计算连续 log return。
- 每个 `{A,B}` 只保留双方都有效的共同时间戳。
- 任何 5m 缺口都会切断连续收益段，不跨缺口构造长收益。
- 所有正式 candle 读取都来自当前 5m `candles` 表；1d 市场池数据来自独立 `daily_candles` 表。
- `dataCutoff` 之后或尚未收盘的 bar 不进入矩阵。

`MarketFrame` 使用 Polars 完成排序、pivot、收益和 rolling 特征，交易撮合、仓位与权益仍由 TypeScript 状态机处理。

## 4. FFT signed cross-correlation

短序列或小 lag 直接逐 lag 使用精确核。工作量达到阈值且 `maxLagBars >= 8` 时：

1. 对两条收益序列中心化、标准化；
2. 用一次 FFT 计算全部正负 lag 的规范化互相关；
3. 所有 lag 的统计量仍进入 FDR 分母；
4. 取若干峰值候选；
5. 用相邻点抛物线插值得到 `lagEstimateBars`；
6. 在候选 lag 上调用原精确核复算最终指标。

回归测试要求 FFT 与精确逐 lag 的相关、Lag Edge 和 p-value 误差小于 `1e-10`，并在长序列、`maxLagBars=24` 时恢复正确方向。

## 5. 排名而非硬布尔筛选

具备足够共同样本的每个组合都会选出一个最佳方向和 lag，并得到有限分数。统计检验只形成状态：

- `validated`
- `provisional`
- `observed`

FDR 或置换未通过不会删除组合，也不会让 `rankedCandidateCount` 归零。最终输出可由 `maxPairs` 截取，但诊断仍记录全部成功评分的组合数。

当前综合分使用训练/验证 Lag Edge、验证方向命中、lag/符号稳定性、统计置信度和趋势调整。原始指标全部随结果保存，便于解释排序变化。

## 6. 滚动样本隔离

正式研究使用 training → validation → test 的滚动 folds。readiness 需要覆盖：

```text
lookbackBars
+ 多 fold 的 rollStepBars 历史
+ maxLagBars / overlap / validation 缓冲
```

切分首先保留 `minOverlapBars + maxLagBars` 的训练样本；短窗口按比例缩小 validation/test。验证段不足时组合仍进入连续评分，但标记为 `observed`，不会用训练指标伪装验证通过。窗口连最小训练段都无法提供时才明确失败。相同数据、配置、截止时间、策略版本和随机种子必须得到确定性结果。

## 7. 回测语义

- 信号只读取已收盘 bar，在下一根 5m bar 成交。
- 先平仓再开仓，多配对共享现金和权益。
- 单标的净敞口、总名义敞口、最大持仓数和手续费预留统一限制。
- 自动持有期为 48–288 根 5m bar，即真实 4–24 小时。
- funding 只在 UTC 整点结算一次，缺失样本不回填。
- 动态回测只允许当日 selection 在其 `effectiveFrom` 后开仓，并保留 universe/research/selection 归因。

历史没有可重建的 impact 深度，因此回测不伪造盘口滑点；Paper Trading 才使用实时 impact bid/ask。

## 8. 参数寻优边界

寻优只改变交易层参数，例如：

- `signalZ`
- `positionPct`
- `maxPositions`
- TP/SL sigma 倍数
- `maxHoldBars`
- 成本地板、杠杆和敞口限制

研究结构参数（FDR、置换、lag 范围、fold 定义）不与交易参数混在一次寻优中。优化器使用样本内、验证窗和独立测试窗，缓存相同 trial，并输出逐轴敏感度。

## 9. 必须保留的诊断

每日研究：

```text
symbolCount
pairCombinationCount
pairAxisBuiltCount
pairAxisRejectedByOverlap
pairAxisSampleMin / Median / Max
hypothesisCount
fdrPassedCount
permutationPassedCount
validationPassedCount
rankedCandidateCount
stableCandidateCount
selectedPairCount
```

动态回测：

```text
signalEvaluatedCount
signalTriggeredCount
skippedNoShock
skippedCostFloor
skippedPositionLimit
skippedSymbolExposure
skippedInsufficientMargin
openedPairCount
closedTradeCount
```

这样可以明确区分“没有完整行情”“共同样本不足”“有评分但未触发”“因成本或风控未开仓”。

## 10. 回归验收

- 20 个完整标的得到 190 个无序候选。
- 50 个完整标的得到 1225 个无序候选。
- 不含 BTC 的市场池可以恢复注入的 Lead-Lag。
- 修改或删除 BTC 数据不改变其他两腿的 pair-local 结果。
- 同一 `{A,B}` 不出现反向重复行。
- 研究、信号与交易的生产 candle 查询均只返回 5m；每日市场池单独读取 `daily_candles` 的 1d 数据。
- 每日市场池只读取决策点前一个完整 UTC 日的独立 1d bar。
- 十二根 5m bar 内 funding 只结算一次。
- 静态、动态、Paper 和 worker 测试及两份 TypeScript typecheck 全部通过。

当前版本：

```text
lead-lag-research-v8-5m-daily-rolling-score
lead-lag-portfolio-v11-5m-daily-score-topk
```
