// Formatting helpers for panel UI (pure, no runes).
import { ApiError } from './api.ts';

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'N/A';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const text = value >= 100 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, '');
  return `${text} ${units[unit]}`;
}

const BARE_UTC_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/** Format an ISO timestamp/Date as UTC "YYYY-MM-DD HH:mm". Invalid input -> "N/A". */
export function formatDate(value: string | number | Date | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'N/A';
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'N/A';
    date = new Date(value);
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return 'N/A';
    // Bare SQLite timestamps ("YYYY-MM-DD HH:MM[:SS(.sss)]") carry no zone.
    // they are stored in UTC. Normalize to ISO-with-Z before parsing so they
    // are not misinterpreted as local time. ISO strings with an explicit
    // Z/offset and pure dates are left untouched.
    if (BARE_UTC_TIMESTAMP_RE.test(trimmed)) {
      date = new Date(`${trimmed.replace(' ', 'T')}Z`);
    } else {
      date = new Date(trimmed);
    }
  } else {
    return 'N/A';
  }
  if (!Number.isFinite(date.getTime())) return 'N/A';
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

export function truncate(text: string, max: number, ellipsis = '…'): string {
  if (typeof text !== 'string') return '';
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return '';
  if (text.length <= max) return text;
  if (max <= ellipsis.length) return ellipsis.slice(0, max);
  return text.slice(0, max - ellipsis.length) + ellipsis;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.message !== '') return err.message;
    if (err.code !== '') return err.code;
    return 'Request failed';
  }
  if (err instanceof Error) {
    return err.message !== '' ? err.message : 'Unexpected error';
  }
  if (typeof err === 'string') {
    const trimmed = err.trim();
    return trimmed !== '' ? trimmed : 'Something went wrong';
  }
  if (typeof err === 'object' && err !== null) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim() !== '') return message;
  }
  return 'Something went wrong';
}
