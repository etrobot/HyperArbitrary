export function number(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function percent(value: number | null | undefined, digits = 2, signed = false): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${signed && value > 0 ? '+' : ''}${value.toFixed(digits)}%`;
}

export function money(value: number | null | undefined, digits = 2, compact = false): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (compact) {
    const absolute = Math.abs(value);
    const suffix = absolute >= 1e9 ? 'B' : absolute >= 1e6 ? 'M' : absolute >= 1e3 ? 'K' : '';
    const divisor = suffix === 'B' ? 1e9 : suffix === 'M' ? 1e6 : suffix === 'K' ? 1e3 : 1;
    return `${value < 0 ? '-$' : '$'}${(absolute / divisor).toFixed(digits)}${suffix}`;
  }
  return `${value < 0 ? '-$' : '$'}${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function time(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour: '2-digit', minute: '2-digit', month: '2-digit', day: '2-digit' });
}

export function tone(value: number | null | undefined): string {
  return value === null || value === undefined ? '' : value > 0 ? 'positive' : value < 0 ? 'negative' : '';
}

/** 将 15m bar 数（含 FFT 插值得到的小数 bar）显示为实际时长。 */
export function lagDuration(bars: number | null | undefined): string {
  if (bars === null || bars === undefined || !Number.isFinite(bars)) return '—';
  const totalMinutes = Math.max(0, Math.round(bars * BAR_MINUTES));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}
import { BAR_MINUTES } from '../../../shared/constants';
