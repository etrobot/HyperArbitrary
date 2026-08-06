import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream, readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import pl from 'nodejs-polars';

import { HYPERLIQUID_MARKET_ARCHIVE_URL } from '../../../shared/constants.js';
import type { MarketUniverseStatus } from '../../../shared/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const ARCHIVE_ENTRY_GLOB = 'data/hyperliquid/futures/*-1h-futures.feather';
const DEFAULT_ARCHIVE_PATH = resolve('data/hyperliquid_download-data.7z');
const DEFAULT_EXTRACT_PATH = resolve('data/hyperliquid-market-archive');

export type ArchiveFailureKind = 'not_found' | 'network' | 'decompression' | 'format';

export class AssetCtxArchiveError extends Error {
  constructor(readonly kind: ArchiveFailureKind, message: string, readonly date: string) {
    super(message);
    this.name = 'AssetCtxArchiveError';
  }
}

export interface AssetCtxArchiveRecord {
  timestamp: number;
  symbol: string;
  dayNtlVlm: number;
}

export interface AssetCtxArchiveFile {
  requestedDate: string;
  archiveUrl: string;
  archiveEntry: string;
  compressedBytes: number;
  decompressedBytes: number;
  contentHash: string;
  firstTimestamp: number | null;
  lastTimestamp: number | null;
  rowCount: number;
  symbolCount: number;
  parseErrorCount: number;
  records: AssetCtxArchiveRecord[];
}

export interface AssetCtxArchiveUniverse {
  status: Extract<MarketUniverseStatus, 'ready' | 'unavailable' | 'invalid'>;
  sourceTimestamp: number | null;
  sourceAgeMs: number | null;
  symbols: string[];
  dayNtlVlmBySymbol: Record<string, number>;
  candidateSymbolCount: number;
  warning?: string;
  failureKind?: ArchiveFailureKind;
}

function dateString(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10).replaceAll('-', '');
}

function dateTimestamp(date: string): number {
  if (!/^\d{8}$/.test(date)) throw new AssetCtxArchiveError('format', `日期格式无效：${date}`, date);
  const timestamp = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp)) throw new AssetCtxArchiveError('format', `日期无效：${date}`, date);
  return timestamp;
}

function parseNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** CSV parser retained for small legacy fixtures and archive-format tests. */
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += char;
  }
  if (field.length || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  return rows.filter((item) => item.some((value) => value.trim().length > 0));
}

function headerKey(value: string): string {
  return value.trim().toLowerCase().replaceAll('_', '').replaceAll('-', '');
}

function requiredIndex(headers: string[], names: string[]): number {
  const wanted = new Set(names.map(headerKey));
  return headers.findIndex((header) => wanted.has(headerKey(header)));
}

function normalizeTimestamp(value: number): number {
  if (value > 0 && value < 1e11) return value * 1000;
  return value;
}

export function parseAssetCtxArchiveCsv(input: { date: string; text: string; compressedBytes?: number; archiveUrl?: string; archiveEntry?: string }): AssetCtxArchiveFile {
  const rows = parseCsvRows(input.text);
  const header = rows.shift();
  if (!header) throw new AssetCtxArchiveError('format', 'CSV 没有表头', input.date);
  const timestampIndex = requiredIndex(header, ['timestamp', 'time', 'datetime', 'date']);
  const symbolIndex = requiredIndex(header, ['symbol', 'coin']);
  const volumeIndex = requiredIndex(header, ['dayNtlVlm', 'day_ntl_vlm']);
  if (timestampIndex < 0 || symbolIndex < 0 || volumeIndex < 0) {
    throw new AssetCtxArchiveError('format', `CSV 缺少 timestamp/symbol/dayNtlVlm 字段：${header.join(',')}`, input.date);
  }
  const records: AssetCtxArchiveRecord[] = [];
  let parseErrorCount = 0;
  const duplicateKeys = new Set<string>();
  const lastTimestampBySymbol = new Map<string, number>();
  const timestamps: number[] = [];
  for (const row of rows) {
    const timestampValue = parseNumber(row[timestampIndex] ?? '');
    const symbol = (row[symbolIndex] ?? '').trim();
    const volume = parseNumber(row[volumeIndex] ?? '');
    const timestamp = timestampValue === null ? null : normalizeTimestamp(timestampValue);
    if (timestamp === null || !Number.isFinite(timestamp) || !symbol || volume === null || volume < 0) { parseErrorCount += 1; continue; }
    const key = `${symbol}\u0000${timestamp}`;
    if (duplicateKeys.has(key)) throw new AssetCtxArchiveError('format', `重复 symbol + timestamp：${key}`, input.date);
    const previousTimestamp = lastTimestampBySymbol.get(symbol);
    if (previousTimestamp !== undefined && timestamp < previousTimestamp) throw new AssetCtxArchiveError('format', `同一 symbol 时间戳不单调：${symbol}`, input.date);
    lastTimestampBySymbol.set(symbol, timestamp);
    duplicateKeys.add(key);
    timestamps.push(timestamp);
    records.push({ timestamp, symbol, dayNtlVlm: volume });
  }
  records.sort((a, b) => a.timestamp - b.timestamp || a.symbol.localeCompare(b.symbol));
  return {
    requestedDate: input.date,
    archiveUrl: input.archiveUrl ?? HYPERLIQUID_MARKET_ARCHIVE_URL,
    archiveEntry: input.archiveEntry ?? input.date,
    compressedBytes: input.compressedBytes ?? 0,
    decompressedBytes: Buffer.byteLength(input.text),
    contentHash: createHash('sha256').update(input.text).digest('hex'),
    firstTimestamp: timestamps.length ? Math.min(...timestamps) : null,
    lastTimestamp: timestamps.length ? Math.max(...timestamps) : null,
    rowCount: records.length,
    symbolCount: new Set(records.map((record) => record.symbol)).size,
    parseErrorCount,
    records,
  };
}

interface ArchiveCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface ArchiveSeries {
  symbol: string;
  rows: ArchiveCandle[];
  parseErrorCount: number;
  bytes: number;
}

interface PreparedArchive {
  archivePath: string;
  extractPath: string;
  archiveUrl: string;
  compressedBytes: number;
  entries: string[];
}

let sevenZipCommand: string | undefined;

function findSevenZip(date: string): string {
  if (sevenZipCommand) return sevenZipCommand;
  for (const candidate of ['7z', '7zz']) {
    try {
      execFileSync(candidate, ['--help'], { stdio: 'ignore' });
      sevenZipCommand = candidate;
      return candidate;
    } catch {
      // Try the next installed command name.
    }
  }
  throw new AssetCtxArchiveError('decompression', '系统未安装 7z 或 7zz，无法读取市场数据归档', date);
}

function runSevenZip(args: string[], date: string): string {
  try {
    return execFileSync(findSevenZip(date), args, { maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
  } catch (error) {
    throw new AssetCtxArchiveError('decompression', `7z 操作失败：${error instanceof Error ? error.message : String(error)}`, date);
  }
}

function archiveEntries(archivePath: string, date: string): string[] {
  const output = runSevenZip(['l', '-slt', archivePath], date);
  const listed = [...output.matchAll(/^Path = (.+)$/gm)]
    .map((match) => match[1]!.trim())
    .filter((entry) => /^data\/hyperliquid\/futures\/.*-1h-futures\.feather$/.test(entry));
  // The mirror contains pairs such as KBONK/kBONK. A normal macOS volume is
  // case-insensitive, so retain the lower-case API spelling once rather than
  // extracting one file over the other and assigning its data twice.
  const byCaseInsensitivePath = new Map<string, string>();
  for (const entry of listed) {
    const key = entry.toLowerCase();
    const current = byCaseInsensitivePath.get(key);
    const entryBase = entry.split('/').pop() ?? entry;
    const currentBase = current?.split('/').pop() ?? current;
    if (!current || (/^[a-z]/.test(entryBase) && !/^[a-z]/.test(currentBase!))) byCaseInsensitivePath.set(key, entry);
  }
  const entries = [...byCaseInsensitivePath.values()];
  if (!entries.length) throw new AssetCtxArchiveError('format', '7z 归档中没有 data/hyperliquid/futures/*-1h-futures.feather', date);
  return entries;
}

async function downloadArchive(input: { url: string; archivePath: string; fetcher: typeof fetch; date: string }): Promise<number> {
  try {
    const existing = await stat(input.archivePath);
    if (existing.size > 0) return existing.size;
  } catch {
    // Download below.
  }
  let response: Response;
  try {
    // Deliberately no requester-pays or S3 headers: this is a public bulk URL.
    response = await input.fetcher(input.url);
  } catch (error) {
    throw new AssetCtxArchiveError('network', `市场归档下载失败：${error instanceof Error ? error.message : String(error)}`, input.date);
  }
  if (response.status === 404) throw new AssetCtxArchiveError('not_found', `市场归档不存在：${input.url}`, input.date);
  if (!response.ok) throw new AssetCtxArchiveError('network', `市场归档请求返回 HTTP ${response.status}`, input.date);
  await mkdir(dirname(input.archivePath), { recursive: true });
  const partialPath = `${input.archivePath}.part`;
  try {
    if (response.body) await pipeline(Readable.fromWeb(response.body as any), createWriteStream(partialPath));
    else await writeFile(partialPath, new Uint8Array(await response.arrayBuffer()));
    await rename(partialPath, input.archivePath);
    return (await stat(input.archivePath)).size;
  } catch (error) {
    throw new AssetCtxArchiveError('network', `市场归档写入失败：${error instanceof Error ? error.message : String(error)}`, input.date);
  }
}

async function ensureExtracted(input: { archivePath: string; extractPath: string; entries: string[]; date: string }): Promise<void> {
  const targetDirectory = join(input.extractPath, 'data', 'hyperliquid', 'futures');
  const expected = new Set(input.entries.map((entry) => entry.split('/').pop()!.toLowerCase()));
  let extracted = new Set<string>();
  try {
    extracted = new Set((await readdir(targetDirectory)).map((entry) => entry.toLowerCase()).filter((entry) => expected.has(entry)));
  } catch {
    // Extract below.
  }
  if (extracted.size === expected.size) return;
  await mkdir(input.extractPath, { recursive: true });
  // Pass the manifest entries explicitly. Some p7zip builds do not expand
  // the wildcard to lower-case HIP-3 filenames in a solid archive.
  runSevenZip(['x', '-y', '-aoa', input.archivePath, ...input.entries, `-o${input.extractPath}`], input.date);
  try {
    extracted = new Set((await readdir(targetDirectory)).map((entry) => entry.toLowerCase()).filter((entry) => expected.has(entry)));
  } catch {
    extracted = new Set();
  }
  if (extracted.size !== expected.size) {
    // Older p7zip releases can stop the explicit selection before the final
    // lower-case entries in this archive. Recover those entries as a small
    // second selection instead of silently dropping markets.
    const missing = input.entries
      .map((entry) => entry.split('/').pop()!)
      .filter((entry) => !extracted.has(entry.toLowerCase()));
    for (const prefix of new Set(missing.map((entry) => entry[0]!))) {
      runSevenZip(['x', '-y', '-aoa', input.archivePath, `data/hyperliquid/futures/${prefix}*-1h-futures.feather`, `-o${input.extractPath}`], input.date);
    }
    extracted = new Set((await readdir(targetDirectory)).map((entry) => entry.toLowerCase()).filter((entry) => expected.has(entry)));
  }
  if (extracted.size !== expected.size) throw new AssetCtxArchiveError('format', '7z 归档提取后缺少 1h futures 文件', input.date);
}

function symbolFromArchiveEntry(entry: string): string {
  const file = entry.split('/').pop() ?? entry;
  const base = file.replace(/-1h-futures\.feather$/, '');
  const quotePair = base.match(/^(.*)_([^_]+)_\2$/);
  const rawSymbol = quotePair?.[1] ?? base;
  const separator = rawSymbol.indexOf('-');
  // The downloader encodes HIP-3 names as DEX-ASSET; the API uses DEX:ASSET.
  return separator > 0 ? `${rawSymbol.slice(0, separator).toLowerCase()}:${rawSymbol.slice(separator + 1)}` : rawSymbol;
}

function loadArchiveSeries(filePath: string, entry: string, date: string): ArchiveSeries {
  try {
    const frame = pl.readIPC(readFileSync(filePath)) as any;
    const dates = frame.getColumn('date').toArray() as unknown[];
    const opens = frame.getColumn('open').toArray() as unknown[];
    const highs = frame.getColumn('high').toArray() as unknown[];
    const lows = frame.getColumn('low').toArray() as unknown[];
    const closes = frame.getColumn('close').toArray() as unknown[];
    const volumes = frame.getColumn('volume').toArray() as unknown[];
    const rows: ArchiveCandle[] = [];
    let parseErrorCount = 0;
    const timestamps = new Set<number>();
    for (let index = 0; index < dates.length; index += 1) {
      const timestamp = parseNumber(dates[index]);
      const open = parseNumber(opens[index]);
      const high = parseNumber(highs[index]);
      const low = parseNumber(lows[index]);
      const close = parseNumber(closes[index]);
      const volume = parseNumber(volumes[index]);
      if (timestamp === null || open === null || high === null || low === null || close === null || volume === null
        || timestamp < 0 || timestamp % HOUR_MS !== 0 || open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0
        || high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
        parseErrorCount += 1;
        continue;
      }
      if (timestamps.has(timestamp)) throw new AssetCtxArchiveError('format', `归档存在重复时间点：${entry}@${timestamp}`, date);
      timestamps.add(timestamp);
      rows.push({ timestamp, open, high, low, close, volume });
    }
    rows.sort((a, b) => a.timestamp - b.timestamp);
    return { symbol: symbolFromArchiveEntry(entry), rows, parseErrorCount, bytes: statSync(filePath).size };
  } catch (error) {
    if (error instanceof AssetCtxArchiveError) throw error;
    throw new AssetCtxArchiveError('format', `Feather 归档格式无效：${entry}：${error instanceof Error ? error.message : String(error)}`, date);
  }
}

export async function fetchAssetCtxArchiveFile(input: {
  date: string;
  archiveUrl?: string;
  archivePath?: string;
  extractPath?: string;
  fetcher?: typeof fetch;
}): Promise<AssetCtxArchiveFile> {
  return new AssetCtxArchiveProvider({
    archiveUrl: input.archiveUrl,
    archivePath: input.archivePath,
    extractPath: input.extractPath,
    fetcher: input.fetcher,
  }).file(input.date);
}

export class AssetCtxArchiveProvider {
  private readonly files = new Map<string, AssetCtxArchiveFile>();
  private readonly series = new Map<string, ArchiveSeries>();
  private prepared: Promise<PreparedArchive> | null = null;

  constructor(private readonly options: {
    maxLookbackDays?: number;
    archiveUrl?: string;
    archivePath?: string;
    extractPath?: string;
    fetcher?: typeof fetch;
    fetchFile?: (date: string) => Promise<AssetCtxArchiveFile>;
  } = {}) {}

  private async prepare(date: string): Promise<PreparedArchive> {
    if (!this.prepared) {
      const archiveUrl = this.options.archiveUrl ?? HYPERLIQUID_MARKET_ARCHIVE_URL;
      const archivePath = this.options.archivePath ?? DEFAULT_ARCHIVE_PATH;
      const extractPath = this.options.extractPath ?? DEFAULT_EXTRACT_PATH;
      this.prepared = (async () => {
        const compressedBytes = await downloadArchive({ url: archiveUrl, archivePath, fetcher: this.options.fetcher ?? fetch, date });
        const entries = archiveEntries(archivePath, date);
        await ensureExtracted({ archivePath, extractPath, entries, date });
        return { archivePath, extractPath, archiveUrl, compressedBytes, entries };
      })();
    }
    return this.prepared;
  }

  private async readDate(date: string): Promise<AssetCtxArchiveFile> {
    const day = dateTimestamp(date);
    const prepared = await this.prepare(date);
    const records: AssetCtxArchiveRecord[] = [];
    let rowCount = 0;
    let parseErrorCount = 0;
    let decompressedBytes = 0;
    for (const entry of prepared.entries) {
      const filePath = resolve(join(prepared.extractPath, entry));
      let series = this.series.get(entry);
      if (!series) {
        series = loadArchiveSeries(filePath, entry, date);
        this.series.set(entry, series);
      }
      rowCount += series.rows.length;
      parseErrorCount += series.parseErrorCount;
      decompressedBytes += series.bytes;
      const windowStart = day - DAY_MS;
      const rows = series.rows.filter((row) => row.timestamp >= windowStart && row.timestamp < day);
      if (rows.length !== 24) continue;
      if (rows.some((row, index) => row.timestamp !== windowStart + index * HOUR_MS)) continue;
      const estimatedNotional = rows.reduce((sum, row) => sum + row.volume * ((row.high + row.low + row.close) / 3), 0);
      records.push({ timestamp: day, symbol: series.symbol, dayNtlVlm: estimatedNotional });
    }
    records.sort((a, b) => a.symbol.localeCompare(b.symbol));
    const serialized = JSON.stringify(records);
    return {
      requestedDate: date,
      archiveUrl: prepared.archiveUrl,
      archiveEntry: ARCHIVE_ENTRY_GLOB,
      compressedBytes: prepared.compressedBytes,
      decompressedBytes,
      contentHash: createHash('sha256').update(serialized).digest('hex'),
      firstTimestamp: records.length ? day - DAY_MS : null,
      lastTimestamp: records.length ? day : null,
      rowCount,
      symbolCount: records.length,
      parseErrorCount,
      records,
    };
  }

  async file(date: string): Promise<AssetCtxArchiveFile> {
    const cached = this.files.get(date);
    if (cached) return cached;
    const file = await (this.options.fetchFile ? this.options.fetchFile(date) : this.readDate(date));
    this.files.set(date, file);
    return file;
  }

  async universeAtOrBefore(decisionTime: number, limit = 50, maxAgeMs = 31 * DAY_MS): Promise<AssetCtxArchiveUniverse> {
    const candidates = new Map<string, AssetCtxArchiveRecord>();
    const maxDays = Math.max(1, Math.ceil(maxAgeMs / DAY_MS) + 1, this.options.maxLookbackDays ?? 0);
    let lastFailure: AssetCtxArchiveError | undefined;
    for (let offset = 1; offset <= maxDays; offset += 1) {
      const date = dateString(decisionTime - offset * DAY_MS);
      let file: AssetCtxArchiveFile;
      try { file = await this.file(date); }
      catch (error) {
        if (error instanceof AssetCtxArchiveError) {
          lastFailure = error;
          if (error.kind === 'format' || error.kind === 'decompression') return { status: 'invalid', sourceTimestamp: null, sourceAgeMs: null, symbols: [], dayNtlVlmBySymbol: {}, candidateSymbolCount: 0, failureKind: error.kind, warning: error.message };
          continue;
        }
        throw error;
      }
      if (file.parseErrorCount > 0) return { status: 'invalid', sourceTimestamp: null, sourceAgeMs: null, symbols: [], dayNtlVlmBySymbol: {}, candidateSymbolCount: 0, failureKind: 'format', warning: `${date} 归档存在 ${file.parseErrorCount} 条无法解析记录` };
      for (const record of file.records) {
        if (record.timestamp <= decisionTime && (!candidates.has(record.symbol) || candidates.get(record.symbol)!.timestamp < record.timestamp)) candidates.set(record.symbol, record);
      }
      if (candidates.size > 0) break;
    }
    const records = [...candidates.values()].filter((record) => decisionTime - record.timestamp <= maxAgeMs && record.timestamp <= decisionTime);
    if (!records.length) return { status: 'unavailable', sourceTimestamp: null, sourceAgeMs: null, symbols: [], dayNtlVlmBySymbol: {}, candidateSymbolCount: 0, failureKind: lastFailure?.kind, warning: lastFailure?.message ?? '历史 1h 归档在新鲜度上限内不可用' };
    records.sort((a, b) => b.dayNtlVlm - a.dayNtlVlm || a.symbol.localeCompare(b.symbol));
    const selected = records.slice(0, Math.max(1, Math.trunc(limit)));
    const sourceTimestamp = Math.max(...records.map((record) => record.timestamp));
    return {
      status: selected.length >= 2 ? 'ready' : 'unavailable',
      sourceTimestamp,
      sourceAgeMs: decisionTime - sourceTimestamp,
      symbols: selected.map((record) => record.symbol),
      dayNtlVlmBySymbol: Object.fromEntries(selected.map((record) => [record.symbol, record.dayNtlVlm])),
      candidateSymbolCount: records.length,
      warning: selected.length < 2 ? '历史归档在该决策日少于两个有效市场' : 'estimatedNotionalVolume：由归档中的 1h OHLCV 重建，不是历史 dayNtlVlm',
    };
  }
}
