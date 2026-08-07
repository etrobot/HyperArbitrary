import { MAX_AUTO_HOLD_BARS, MIN_AUTO_HOLD_BARS, SIGNAL_VOLATILITY_LOOKBACK_BARS } from '../../../shared/constants.js';
import type { PairResearchResult, PortfolioBacktestConfig } from '../../../shared/types.js';

/** 回测最小数据门槛：信号波动率窗口 + 配对 lag / 持有窗口缓冲。 */
export function requiredBacktestBars(
  pairs: Pick<PairResearchResult, 'lagBars'>[],
  config: Pick<Partial<PortfolioBacktestConfig>, 'maxHoldBars'> = {},
): number {
  const maxLag = pairs.reduce((max, pair) => Math.max(max, pair.lagBars), 1);
  const maxHold = typeof config.maxHoldBars === 'number' && config.maxHoldBars > 0
    ? Math.trunc(config.maxHoldBars)
    : Math.max(MIN_AUTO_HOLD_BARS, Math.min(MAX_AUTO_HOLD_BARS, 2 * maxLag));
  return SIGNAL_VOLATILITY_LOOKBACK_BARS + Math.max(maxLag, maxHold) + 2;
}
