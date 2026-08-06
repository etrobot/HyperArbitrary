import { AssetCtxArchiveError, fetchAssetCtxArchiveFile } from '../backend/src/services/assetCtxArchive.js';
import { config } from '../backend/src/config.js';

const dates = process.argv.slice(2);
if (!dates.length) throw new Error('用法：tsx scripts/verifyAssetCtxArchive.ts YYYYMMDD [YYYYMMDD ...]');

const reports: unknown[] = [];
let parseableDays = 0;
let missingDays = 0;
let invalidDays = 0;
let staleDays = 0;
const states: string[] = [];
const intervals: number[] = [];
for (const date of dates) {
  try {
    const report = await fetchAssetCtxArchiveFile({ date, archiveUrl: config.hyperliquidMarketArchiveUrl, archivePath: config.hyperliquidMarketArchivePath, extractPath: config.hyperliquidMarketArchiveExtractPath });
    const decisionTime = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00.000Z`);
    const bySymbol = new Map<string, number>();
    for (const record of report.records) {
      const previous = bySymbol.get(record.symbol);
      if (previous !== undefined && record.timestamp > previous) intervals.push(record.timestamp - previous);
      bySymbol.set(record.symbol, record.timestamp);
    }
    const freshRecord = report.records.filter((record) => record.timestamp <= decisionTime).sort((a, b) => b.timestamp - a.timestamp)[0];
    const state = freshRecord ? 'fresh' : 'stale';
    parseableDays += 1;
    if (state === 'stale') staleDays += 1;
    states.push(state);
    reports.push({ ...report, requestedDate: date, downloadStatus: 'ok', records: undefined, sourceTimestamp: freshRecord?.timestamp ?? null, sourceAgeMs: freshRecord ? decisionTime - freshRecord.timestamp : null, state });
  } catch (error) {
    const failure = error instanceof AssetCtxArchiveError ? error : undefined;
    if (failure?.kind === 'not_found') missingDays += 1;
    else invalidDays += 1;
    states.push(failure?.kind === 'not_found' ? 'missing' : 'invalid');
    reports.push({ requestedDate: date, downloadStatus: failure?.kind ?? 'network', error: error instanceof Error ? error.message : String(error) });
  }
}
const percentile = (values: number[], p: number): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? null;
};
let longestMissingStreak = 0;
let currentMissingStreak = 0;
for (const state of states) {
  if (state === 'missing') { currentMissingStreak += 1; longestMissingStreak = Math.max(longestMissingStreak, currentMissingStreak); }
  else currentMissingStreak = 0;
}
process.stdout.write(`${JSON.stringify({ requestedDays: dates.length, archiveEntryDays: parseableDays, parseableDays, freshAtDecisionDays: states.filter((state) => state === 'fresh').length, missingDays, staleDays, invalidDays, coverageRatio: dates.length ? states.filter((state) => state === 'fresh').length / dates.length : 0, longestMissingStreak, adjacentRecordIntervalMs: { p50: percentile(intervals, .5), p95: percentile(intervals, .95), p99: percentile(intervals, .99), max: intervals.length ? Math.max(...intervals) : null }, reports }, null, 2)}\n`);
