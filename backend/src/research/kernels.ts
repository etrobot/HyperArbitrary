export interface LeadLagEvaluation {
  lag: number;
  lagged: number;
  synchronous: number;
  edge: number;
  sign: 1 | -1;
  accuracy: number;
  shape: number;
  pValue: number;
}

function value(values: Float64Array | number[], index: number): number {
  const item = values[index];
  if (item === undefined) throw new Error(`研究 TypedArray 缺少下标 ${index}`);
  return item;
}

function correlationOffset(left: Float64Array | number[], leftStart: number, right: Float64Array | number[], rightStart: number, length: number): number {
  if (length < 3) return 0;
  let leftSum = 0; let rightSum = 0;
  for (let i = 0; i < length; i += 1) { leftSum += value(left, leftStart + i); rightSum += value(right, rightStart + i); }
  const lm = leftSum / length; const rm = rightSum / length;
  let xx = 0; let yy = 0; let xy = 0;
  for (let i = 0; i < length; i += 1) {
    const x = value(left, leftStart + i) - lm; const y = value(right, rightStart + i) - rm;
    xx += x * x; yy += y * y; xy += x * y;
  }
  return xx <= 1e-14 || yy <= 1e-14 ? 0 : xy / Math.sqrt(xx * yy);
}

function betaOffset(y: Float64Array | number[], yStart: number, x: Float64Array | number[], xStart: number, length: number): number {
  if (length <= 0) return 0;
  let xSum = 0; let ySum = 0;
  for (let i = 0; i < length; i += 1) { xSum += value(x, xStart + i); ySum += value(y, yStart + i); }
  const xm = xSum / length; const ym = ySum / length;
  let numerator = 0; let denominator = 0;
  for (let i = 0; i < length; i += 1) {
    const dx = value(x, xStart + i) - xm;
    numerator += dx * (value(y, yStart + i) - ym);
    denominator += dx * dx;
  }
  return denominator <= 1e-14 ? 0 : numerator / denominator;
}

function erf(input: number): number {
  const sign = input < 0 ? -1 : 1; const x = Math.abs(input); const t = 1 / (1 + 0.3275911 * x);
  const polynomial = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1 - polynomial * Math.exp(-x * x));
}

function normalPValue(r: number, n: number): number {
  if (n < 4 || Math.abs(r) >= 1) return Math.abs(r) >= 1 ? 0 : 1;
  const statistic = Math.abs(r) * Math.sqrt((n - 2) / Math.max(1e-12, 1 - r * r));
  return Math.max(0, Math.min(1, 1 - erf(statistic / Math.sqrt(2))));
}

/**
 * Allocation-free pair×lag scan over a contiguous range. The two offsets are
 * explicit: x[t] is compared with y[t+lag], while synchronous correlation
 * uses x[t+lag] and y[t+lag], matching the legacy definition.
 */
export function evaluateTypedRange(
  x: Float64Array | number[],
  y: Float64Array | number[],
  start: number,
  end: number,
  lag: number,
): LeadLagEvaluation {
  const length = Math.max(0, end - start - lag);
  // Accumulate all lagged, synchronous and beta moments in one contiguous
  // scan. This is the hot path: avoid allocating slices and avoid recomputing
  // means/variances for each statistic independently.
  let xSum = 0; let yLagSum = 0; let xSq = 0; let yLagSq = 0; let xyLag = 0;
  let syncXSum = 0; let syncYSum = 0; let syncXSq = 0; let syncYSq = 0; let syncXY = 0;
  for (let i = 0; i < length; i += 1) {
    const xValue = value(x, start + i);
    const yLagValue = value(y, start + i + lag);
    xSum += xValue; yLagSum += yLagValue; xSq += xValue * xValue; yLagSq += yLagValue * yLagValue; xyLag += xValue * yLagValue;
    const syncXValue = value(x, start + i + lag); const syncYValue = value(y, start + i + lag);
    syncXSum += syncXValue; syncYSum += syncYValue; syncXSq += syncXValue * syncXValue; syncYSq += syncYValue * syncYValue; syncXY += syncXValue * syncYValue;
  }
  const correlationFromMoments = (leftSum: number, rightSum: number, leftSq: number, rightSq: number, cross: number): number => {
    if (length < 3) return 0;
    const leftVar = leftSq - leftSum * leftSum / length;
    const rightVar = rightSq - rightSum * rightSum / length;
    return leftVar <= 1e-14 || rightVar <= 1e-14 ? 0 : (cross - leftSum * rightSum / length) / Math.sqrt(leftVar * rightVar);
  };
  const lagged = correlationFromMoments(xSum, yLagSum, xSq, yLagSq, xyLag);
  const synchronous = correlationFromMoments(syncXSum, syncYSum, syncXSq, syncYSq, syncXY);
  const betaDenominator = xSq - xSum * xSum / Math.max(1, length);
  const sign: 1 | -1 = (betaDenominator <= 1e-14 ? 0 : (xyLag - xSum * yLagSum / length) / betaDenominator) >= 0 ? 1 : -1;
  let correct = 0; let sx = 0; let sy = 0; let error = 0; let scale = 0;
  for (let i = 0; i < length; i += 1) {
    const xv = value(x, start + i); const yv = value(y, start + i + lag);
    if (Math.sign(xv) * sign === Math.sign(yv)) correct += 1;
    sx += xv; sy += sign * yv; error += (sx - sy) ** 2; scale += sx ** 2 + sy ** 2;
  }
  return {
    lag, lagged, synchronous, edge: Math.abs(lagged) - Math.abs(synchronous), sign,
    accuracy: length ? correct / length : 0,
    shape: scale <= 1e-14 ? 0 : Math.max(0, 1 - Math.sqrt(error / scale)),
    pValue: normalPValue(lagged, length),
  };
}
