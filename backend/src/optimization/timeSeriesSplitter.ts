/**
 * 嵌套时间序列切分（§7）：研究候选与交易参数只在"开发区间"选择，
 * 最终测试区间封存、只在冻结联合配置后使用一次。
 *
 * 每折严格遵循防未来数据：
 *  - 研究只读取该折 researchEnd 之前已收盘的数据；
 *  - 配对最早从研究 cutoff 的下一根 bar（selectionStart）生效；
 *  - 验证回测窗口 [validationStart, validationEnd) 不包含研究 cutoff 之后边界；
 *  - 短样本不得复用同一窗口冒充样本外。
 */
import { MIN_JOINT_FINAL_TEST_BARS, MIN_JOINT_SCHEDULE_BARS, MIN_JOINT_VALIDATION_BARS } from '../../../shared/constants.js';

export interface JointFold {
  index: number;
  /** 研究可读取的最后时间戳（含）；研究数据必须满足 close_timestamp <= researchEnd。 */
  researchEnd: number;
  /** 冻结配对后最早可开仓的 bar 时间戳（= researchEnd 的下一根已收盘 bar）。 */
  selectionStart: number;
  validationStart: number;
  validationEnd: number;
  trainStart: number;
}

export interface SplitSchedule {
  folds: JointFold[];
  finalTest: { start: number; end: number };
  timeline: number[];
  /** 任务所需的最少已收盘 bar 数。 */
  requiredBars: number;
}

export interface SplitOptions {
  innerFolds: number;
  finalTestRatio: number;
  /** 研究 window（lookbackBars）所需的最少历史 bar。 */
  requiredResearchBars: number;
  /** 每折验证窗最少 bar 数；默认 MIN_JOINT_VALIDATION_BARS。 */
  minValidationBars?: number;
  /** 最终测试窗最少 bar 数；默认 MIN_JOINT_FINAL_TEST_BARS。 */
  minFinalTestBars?: number;
  /** 训练段最少 bar 数；默认 MIN_JOINT_SCHEDULE_BARS。 */
  minTrainBars?: number;
}

/** 在给定总 bar 数与验证参数下，第 0 折 researchEnd 最多能覆盖的 lookback 根数。 */
export function maxFeasibleResearchBars(
  barCount: number,
  options: Omit<SplitOptions, 'requiredResearchBars'>,
): number {
  const n = Math.max(0, Math.trunc(barCount));
  const innerFolds = Math.max(1, Math.trunc(options.innerFolds));
  const finalTestRatio = Math.min(0.5, Math.max(0.1, options.finalTestRatio));
  const minValidationBars = options.minValidationBars ?? MIN_JOINT_VALIDATION_BARS;
  const minFinalTestBars = options.minFinalTestBars ?? MIN_JOINT_FINAL_TEST_BARS;
  const minTrainBars = options.minTrainBars ?? MIN_JOINT_SCHEDULE_BARS;
  if (n < 2) return 0;
  const finalTestLen = Math.max(minFinalTestBars, Math.floor(n * finalTestRatio));
  if (finalTestLen >= n - minTrainBars) return 0;
  const devLen = n - finalTestLen;
  const segmentLen = Math.floor(devLen / (innerFolds + 1));
  if (segmentLen < minValidationBars) return 0;
  return Math.max(0, devLen - segmentLen * innerFolds);
}

/**
 * 构建嵌套 time-series fold 计划。timestamps 必须严格单调递增且只包含已收盘 bar。
 * 少于最低数据要求时抛错（不降级为同窗样本外）。
 */
export function buildSplitSchedule(timestamps: readonly number[], options: SplitOptions): SplitSchedule {
  const timeline = [...timestamps].sort((a, b) => a - b);
  const n = timeline.length;
  const innerFolds = Math.max(1, Math.trunc(options.innerFolds));
  const finalTestRatio = Math.min(0.5, Math.max(0.1, options.finalTestRatio));
  const minValidationBars = options.minValidationBars ?? MIN_JOINT_VALIDATION_BARS;
  const minFinalTestBars = options.minFinalTestBars ?? MIN_JOINT_FINAL_TEST_BARS;
  const minTrainBars = options.minTrainBars ?? MIN_JOINT_SCHEDULE_BARS;
  const requiredResearchBars = Math.max(1, Math.trunc(options.requiredResearchBars));

  if (n < 2) throw new Error('数据不足：联合优化需要至少两个已收盘 bar');
  const at = (index: number): number => {
    const value = timeline[index];
    if (value === undefined) throw new Error(`切分时间轴越界 ${index}`);
    return value;
  };

  // 最终测试窗：最后 finalTestRatio 的 bar，且不少于最低 bar 数。
  const finalTestLen = Math.max(minFinalTestBars, Math.floor(n * finalTestRatio));
  if (finalTestLen >= n - minTrainBars) {
    throw new Error('数据不足：最终测试窗挤占了训练/验证区间，无法形成最低时间折');
  }
  const finalTest = { start: at(n - finalTestLen), end: at(n - 1) + 1 };
  const devLen = n - finalTestLen;

  // 开发区间内部分为 (innerFolds + 1) 段：首段为初始研究，其后每段为一个验证窗
  // （研究区间随折 expanding）。将余数并入初始研究段，保证验证窗等长。
  const segmentLen = Math.floor(devLen / (innerFolds + 1));
  if (segmentLen < minValidationBars) {
    throw new Error(`数据不足：每个验证窗需要至少 ${minValidationBars} 根 bar，当前仅能提供 ${segmentLen} 根`);
  }
  const initialResearchLen = devLen - segmentLen * innerFolds;

  const folds: JointFold[] = [];
  for (let k = 0; k < innerFolds; k += 1) {
    const researchEndIdx = initialResearchLen + k * segmentLen;
    const validationStartIdx = researchEndIdx + 1;
    const validationEndIdx = Math.min(devLen, validationStartIdx + segmentLen);
    if (researchEndIdx < requiredResearchBars) {
      throw new Error(
        `第 ${k} 折研究窗口无法容纳 lookbackBars=${requiredResearchBars} 的历史` +
        `（当前第 0 折最多 ${initialResearchLen} 根；请扩大日期区间或缩小 lookbackBars / innerFolds）`,
      );
    }
    if (validationEndIdx - validationStartIdx < minValidationBars) {
      throw new Error(`数据不足：第 ${k} 折验证窗样本不足 ${minValidationBars} 根 bar`);
    }
    const researchEndTs = at(researchEndIdx);
    folds.push({
      index: k,
      researchEnd: researchEndTs,
      selectionStart: at(validationStartIdx),
      validationStart: at(validationStartIdx),
      validationEnd: at(validationEndIdx - 1) + 1,
      trainStart: at(0),
    });
  }

  assertSchedule(folds, finalTest, timeline, { minValidationBars });
  return { folds, finalTest, timeline, requiredBars: n };
}

/** 严格校验时间单调、非重叠、最低 bar 数与样本外隔离边界。 */
export function assertSchedule(
  folds: readonly JointFold[],
  finalTest: { start: number; end: number },
  timeline: readonly number[],
  options?: { minValidationBars?: number },
): void {
  const minValidationBars = options?.minValidationBars ?? MIN_JOINT_VALIDATION_BARS;
  let previousEnd = Number.NEGATIVE_INFINITY;
  for (const fold of folds) {
    if (fold.validationStart <= fold.researchEnd) throw new Error(`第 ${fold.index} 折验证窗未晚于研究 cutoff`);
    if (fold.validationStart <= previousEnd) throw new Error(`第 ${fold.index} 折验证窗与上一折重叠`);
    if (fold.validationEnd <= fold.validationStart) throw new Error(`第 ${fold.index} 折验证窗为空`);
    if (fold.validationEnd - fold.validationStart < minValidationBars) throw new Error(`第 ${fold.index} 折验证窗样本不足`);
    previousEnd = fold.validationEnd;
  }
  if (finalTest.start <= previousEnd) throw new Error('最终测试窗与开发区间重叠：测试窗必须独立');
  if (finalTest.end <= finalTest.start) throw new Error('最终测试窗为空');
  const last = timeline.at(-1);
  if (last !== undefined && finalTest.end > last + 1) throw new Error('最终测试窗超出数据范围');
}

/** 校验时间单调递增（重复时间戳会导致未来数据泄漏）。 */
export function isStrictlyMonotonic(timestamps: readonly number[]): boolean {
  for (let i = 1; i < timestamps.length; i += 1) {
    if (!(timestamps[i]! > timestamps[i - 1]!)) return false;
  }
  return true;
}
