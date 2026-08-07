export interface StructuredLog {
  level: 'debug' | 'info' | 'warn' | 'error';
  module: string;
  stage: string;
  [key: string]: unknown;
}

/** JSON logs are opt-in so unit tests and normal CLI output stay readable. */
export function structuredLog(event: StructuredLog): void {
  if (process.env.STRUCTURED_LOGS !== '1') return;
  const requiredFields = {
    timestamp: new Date().toISOString(),
    rssMb: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
    runId: null,
    operation: null,
    progress: null,
    datasetVersion: null,
    dataCutoff: null,
    strategyVersion: null,
    featureEngineVersion: null,
    symbolCount: null,
    barCount: null,
    pairCount: null,
    pairCombinationCount: null,
    pairAxisBuiltCount: null,
    pairAxisRejectedByOverlap: null,
    pairAxisSampleMin: null,
    pairAxisSampleMedian: null,
    pairAxisSampleMax: null,
    foldIndex: null,
    hypothesisCount: null,
    fdrPassedCount: null,
    permutationPassedCount: null,
    validationPassedCount: null,
    durationMs: null,
    cacheHit: null,
    message: null,
    error: null,
  };
  process.stdout.write(`${JSON.stringify({ ...requiredFields, ...event })}\n`);
}
