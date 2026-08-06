import { MIN_VALIDATION_BARS } from '../../../shared/constants.js';
import type { ResearchConfig } from '../../../shared/types.js';
import { rollingContextBars, type RollingResearchOptions } from './engine.js';

/**
 * 研究启动前所需的最小已收盘 bar 数。
 * 这是研究路由、pipeline 和测试共同使用的唯一门槛，避免回测或编排层
 * 重新发明一个较小的固定数字。
 */
export function requiredResearchBars(
  config: Pick<ResearchConfig, 'lookbackBars' | 'maxLagBars' | 'minOverlapBars'>,
  options?: Pick<RollingResearchOptions, 'folds' | 'rollStepBars'>,
): number {
  return Math.max(
    rollingContextBars(config, options) + config.maxLagBars,
    config.minOverlapBars + config.maxLagBars + MIN_VALIDATION_BARS,
  );
}
