/**
 * FFT-assisted signed-lag locator.
 *
 * Research inputs are already log returns. We additionally center and scale
 * each fold before convolution; correlation is invariant to this affine
 * transform, while the normalization improves FFT numerical conditioning.
 */

export interface SignedLagCorrelation {
  /** Positive means x leads y; negative means y leads x. Zero is diagnostic only. */
  signedLag: number;
  lagged: number;
  synchronous: number;
  edge: number;
  pValue: number;
}

export interface SignedLagCandidate extends SignedLagCorrelation {
  /** Sub-bar peak estimate from the adjacent absolute-correlation samples. */
  interpolatedSignedLag: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function nextPowerOfTwo(value: number): number {
  let result = 1;
  while (result < value) result *= 2;
  return result;
}

function fft(real: Float64Array, imaginary: Float64Array, inverse: boolean): void {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const realValue = real[i]!; real[i] = real[j]!; real[j] = realValue;
      const imaginaryValue = imaginary[i]!; imaginary[i] = imaginary[j]!; imaginary[j] = imaginaryValue;
    }
  }
  for (let length = 2; length <= n; length *= 2) {
    const angle = (inverse ? 2 : -2) * Math.PI / length;
    const rootReal = Math.cos(angle);
    const rootImaginary = Math.sin(angle);
    for (let start = 0; start < n; start += length) {
      let twiddleReal = 1;
      let twiddleImaginary = 0;
      const half = length / 2;
      for (let offset = 0; offset < half; offset += 1) {
        const even = start + offset;
        const odd = even + half;
        const oddReal = real[odd]! * twiddleReal - imaginary[odd]! * twiddleImaginary;
        const oddImaginary = real[odd]! * twiddleImaginary + imaginary[odd]! * twiddleReal;
        const evenReal = real[even]!;
        const evenImaginary = imaginary[even]!;
        real[even] = evenReal + oddReal;
        imaginary[even] = evenImaginary + oddImaginary;
        real[odd] = evenReal - oddReal;
        imaginary[odd] = evenImaginary - oddImaginary;
        const nextTwiddleReal = twiddleReal * rootReal - twiddleImaginary * rootImaginary;
        twiddleImaginary = twiddleReal * rootImaginary + twiddleImaginary * rootReal;
        twiddleReal = nextTwiddleReal;
      }
    }
  }
  if (inverse) for (let index = 0; index < n; index += 1) {
    real[index] = real[index]! / n;
    imaginary[index] = imaginary[index]! / n;
  }
}

function centeredAndScaled(values: Float64Array): Float64Array {
  if (!values.length) return new Float64Array(0);
  let sum = 0;
  for (const value of values) sum += value;
  const mean = sum / values.length;
  let variance = 0;
  for (const value of values) variance += (value - mean) ** 2;
  const scale = variance > 1e-24 ? Math.sqrt(variance / values.length) : 1;
  const result = new Float64Array(values.length);
  for (let index = 0; index < values.length; index += 1) result[index] = (values[index]! - mean) / scale;
  return result;
}

function prefixes(values: Float64Array): { sum: Float64Array; square: Float64Array } {
  const sum = new Float64Array(values.length + 1);
  const square = new Float64Array(values.length + 1);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    sum[index + 1] = sum[index]! + value;
    square[index + 1] = square[index]! + value * value;
  }
  return { sum, square };
}

function range(prefix: Float64Array, start: number, end: number): number {
  return prefix[end]! - prefix[start]!;
}

function correlationFromMoments(leftSum: number, rightSum: number, leftSquare: number, rightSquare: number, cross: number, length: number): number {
  if (length < 3) return 0;
  const leftVariance = leftSquare - leftSum * leftSum / length;
  const rightVariance = rightSquare - rightSum * rightSum / length;
  if (leftVariance <= 1e-14 || rightVariance <= 1e-14) return 0;
  return (cross - leftSum * rightSum / length) / Math.sqrt(leftVariance * rightVariance);
}

function erf(input: number): number {
  const sign = input < 0 ? -1 : 1;
  const x = Math.abs(input);
  const t = 1 / (1 + 0.3275911 * x);
  const polynomial = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1 - polynomial * Math.exp(-x * x));
}

function normalPValue(correlation: number, length: number): number {
  if (length < 4 || Math.abs(correlation) >= 1) return Math.abs(correlation) >= 1 ? 0 : 1;
  const statistic = Math.abs(correlation) * Math.sqrt((length - 2) / Math.max(1e-12, 1 - correlation * correlation));
  return Math.max(0, Math.min(1, 1 - erf(statistic / Math.sqrt(2))));
}

/** Compute normalized cross-correlation for every signed lag in one FFT. */
export function signedLagCorrelations(xInput: Float64Array, yInput: Float64Array, maxLag: number): SignedLagCorrelation[] {
  const length = Math.min(xInput.length, yInput.length);
  if (length < 3 || maxLag < 1) return [];
  const x = centeredAndScaled(xInput.slice(0, length));
  const y = centeredAndScaled(yInput.slice(0, length));
  const fftSize = nextPowerOfTwo(length * 2 - 1);
  const xReal = new Float64Array(fftSize);
  const xImaginary = new Float64Array(fftSize);
  const yReal = new Float64Array(fftSize);
  const yImaginary = new Float64Array(fftSize);
  for (let index = 0; index < length; index += 1) {
    xReal[index] = x[length - 1 - index]!;
    yReal[index] = y[index]!;
  }
  fft(xReal, xImaginary, false);
  fft(yReal, yImaginary, false);
  for (let index = 0; index < fftSize; index += 1) {
    const real = xReal[index]! * yReal[index]! - xImaginary[index]! * yImaginary[index]!;
    const imaginary = xReal[index]! * yImaginary[index]! + xImaginary[index]! * yReal[index]!;
    xReal[index] = real;
    xImaginary[index] = imaginary;
  }
  fft(xReal, xImaginary, true);

  const xPrefix = prefixes(x);
  const yPrefix = prefixes(y);
  const synchronousProduct = new Float64Array(length + 1);
  for (let index = 0; index < length; index += 1) synchronousProduct[index + 1] = synchronousProduct[index]! + x[index]! * y[index]!;
  const limit = Math.min(Math.trunc(maxLag), length - 3);
  const result: SignedLagCorrelation[] = [];
  for (let signedLag = -limit; signedLag <= limit; signedLag += 1) {
    const absoluteLag = Math.abs(signedLag);
    const overlap = length - absoluteLag;
    const xStart = signedLag < 0 ? absoluteLag : 0;
    const yStart = signedLag > 0 ? absoluteLag : 0;
    const xEnd = xStart + overlap;
    const yEnd = yStart + overlap;
    const lagged = correlationFromMoments(
      range(xPrefix.sum, xStart, xEnd),
      range(yPrefix.sum, yStart, yEnd),
      range(xPrefix.square, xStart, xEnd),
      range(yPrefix.square, yStart, yEnd),
      xReal[length - 1 + signedLag]!,
      overlap,
    );
    const synchronous = correlationFromMoments(
      range(xPrefix.sum, absoluteLag, length),
      range(yPrefix.sum, absoluteLag, length),
      range(xPrefix.square, absoluteLag, length),
      range(yPrefix.square, absoluteLag, length),
      range(synchronousProduct, absoluteLag, length),
      overlap,
    );
    result.push({
      signedLag,
      lagged,
      synchronous,
      edge: Math.abs(lagged) - Math.abs(synchronous),
      pValue: normalPValue(lagged, overlap),
    });
  }
  return result;
}

function interpolatedLag(byLag: Map<number, SignedLagCorrelation>, point: SignedLagCorrelation): number {
  const previous = byLag.get(point.signedLag - 1);
  const next = byLag.get(point.signedLag + 1);
  if (!previous || !next) return point.signedLag;
  const left = Math.abs(previous.lagged);
  const center = Math.abs(point.lagged);
  const right = Math.abs(next.lagged);
  const denominator = left - 2 * center + right;
  if (Math.abs(denominator) <= 1e-12 || denominator >= 0) return point.signedLag;
  const offset = clamp(0.5 * (left - right) / denominator, -0.5, 0.5);
  return point.signedLag + offset;
}

/**
 * Shortlist the strongest signed-lag peaks and their immediate neighbours.
 * All returned statistics remain exact normalized correlations; the FFT only
 * replaces repeated cross-product scans.
 */
export function shortlistSignedLagCandidates(
  correlations: SignedLagCorrelation[],
  peakCount = 6,
): SignedLagCandidate[] {
  const nonZero = correlations.filter((point) => point.signedLag !== 0);
  if (!nonZero.length) return [];
  const ranked = [...nonZero].sort((left, right) => right.edge - left.edge
    || Math.abs(right.lagged) - Math.abs(left.lagged)
    || Math.abs(left.signedLag) - Math.abs(right.signedLag)
    || left.signedLag - right.signedLag);
  const selected = new Set<number>();
  const bestPositive = ranked.find((point) => point.signedLag > 0);
  const bestNegative = ranked.find((point) => point.signedLag < 0);
  if (bestPositive) selected.add(bestPositive.signedLag);
  if (bestNegative) selected.add(bestNegative.signedLag);
  for (const point of ranked.slice(0, Math.max(1, peakCount))) {
    selected.add(point.signedLag);
    for (const neighbour of [point.signedLag - 1, point.signedLag + 1]) {
      if (neighbour !== 0 && correlations.some((candidate) => candidate.signedLag === neighbour)) selected.add(neighbour);
    }
  }
  const byLag = new Map(correlations.map((point) => [point.signedLag, point]));
  return [...selected]
    .map((signedLag) => byLag.get(signedLag)!)
    .map((point) => ({ ...point, interpolatedSignedLag: interpolatedLag(byLag, point) }))
    .sort((left, right) => left.signedLag - right.signedLag);
}
