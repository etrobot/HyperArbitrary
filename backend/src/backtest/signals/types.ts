/**
 * 回测与模拟交易共用的信号契约。
 *
 * Phase 6 验收要求「模拟交易与回测使用同一信号和成本模型」，因此信号判定
 * 不能内联在任何一个引擎里：两侧都只通过这里的输入/输出结构调用
 * `signals/leadLag.ts`。
 */
import type { PaperPositionSide } from '../../../../shared/types.js';

/** 配对方向以 follower 腿命名，回测的 BacktestTrade.side 与模拟持仓同口径 */
export type PairSide = PaperPositionSide;

export interface ShockSignalInput {
  /** 领先腿的逐 bar 对数收益，下标与共同时间轴对齐 */
  leaderReturns: ArrayLike<number>;
  /** 待判定的收益下标；波动率只用该下标之前的样本估计 */
  index: number;
  /** 冲击触发的 z 分数门槛 */
  signalZ: number;
  /** 配对关系符号，决定 follower 腿的方向 */
  relationSign: 1 | -1;
  /** 波动率回看窗口，默认 SIGNAL_VOLATILITY_LOOKBACK_BARS */
  lookbackBars?: number;
  /** 估计波动率所需最少样本，默认 SIGNAL_MIN_VOLATILITY_SAMPLES */
  minSamples?: number;
  /** Optional context/runtime precomputed volatility for this index. */
  precomputedVolatility?: number;
}

export interface ShockSignal {
  triggered: boolean;
  /** 冲击相对滚动波动率的 z 分数；样本不足时为 null */
  z: number | null;
  volatility: number | null;
  side: PairSide;
  /** 领先腿方向与 follower 腿相反，两腿按名义价值做 beta 中性配比 */
  leaderDirection: 1 | -1;
  followerDirection: 1 | -1;
}

/** 配对级平仓判定的输入，收益口径为「两腿合计盈亏 / 该配对占用名义价值」 */
export interface PairExitInput {
  /** 两腿价格变动带来的合计收益率，未扣成本 */
  grossReturn: number;
  /** 已结算 funding（正数为收入），单位与 notional 相同 */
  funding: number;
  /** 开仓手续费，单位与 notional 相同 */
  entryFee: number;
  notional: number;
  heldBars: number;
  takeProfitPct: number;
  stopLossPct: number;
  maxHoldBars: number;
}

export type PairExitReason = 'take_profit' | 'stop_loss' | 'timeout';

export interface PairExitDecision {
  reason: PairExitReason | null;
  /** 已扣除手续费与已结算 funding 的配对收益率 */
  currentReturn: number;
}
