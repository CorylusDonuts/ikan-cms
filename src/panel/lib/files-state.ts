// Pure filesystem-explorer state helpers (no runes, no DOM) so they can be
// imported directly by node:test. See PANEL.md §4.5.
import type {
  Action,
  FileEntry,
  FileMoveEntry,
  RolePermissions,
} from '../../types.ts';
import { formatBytes, formatDate } from './format.ts';

export const KEEP_MARKER = '.keep';
export const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;
export const INTERNAL_DRAG_TYPE = 'application/x-cms-paths';
export const FILES_PAGE_SIZE = 200;

export type SortKey = 'name' | 'uploaded' | 'size';
export type SortDir = 'asc' | 'desc';
export type FileKind = 'image' | 'video' | 'audio' | 'text' | 'pdf' | 'archive' | 'other';

export type Crumb = { label: string; path: string };
export type MovePlan = { from: string; to: string; isFolder: boolean };

/** Maximum number of file keys sent in one `POST /files/delete { keys }` request. */
export const MAX_DELETE_KEYS = 1000;

// ---- Permissions ----------------------------------------------------------

/**
 * True when any folder rule (including the wildcard "*") grants `action`.
 * Used for coarse gating of actions whose concrete target key depends on user
 * input (upload/new file/new folder). The real target key is still checked
 * against `canFolder` before execution / by the server.
 */
export function anyFolderAction(
  perms: Pick<RolePermissions, 'folders'> | null | undefined,
  action: Action,
): boolean {
  const folders = perms?.folders;
  if (folders === null || folders === undefined || typeof folders !== 'object') return false;
  for (const key of Object.keys(folders)) {
    const actions = folders[key];
    if (Array.isArray(actions) && actions.includes(action)) return true;
  }
  return false;
}

// ---- Paths ----------------------------------------------------------------

/** Normalize an object key: strip any leading slashes. */
export function normalizeKeyPath(path: string): string {
  return path.replace(/^\/+/, '');
}

/** Normalize a directory prefix: "" (root) or ending with "/". */
export function normalizeDirPath(path: string): string {
  const clean = normalizeKeyPath(path);
  if (clean === '') return '';
  return clean.endsWith('/') ? clean : `${clean}/`;
}

/** True when the path denotes a directory (root "" or ending with "/"). */
export function isDirPath(path: string): boolean {
  const clean = normalizeKeyPath(path);
  return clean === '' || clean.endsWith('/');
}

/**
 * Join a directory prefix ("" or ending with "/") and a single entry name.
 * `joinDir('docs', 'a.txt')` -> "docs/a.txt". `joinDir('', 'a')` -> "a".
 */
export function joinDir(dir: string, name: string): string {
  const base = normalizeDirPath(dir);
  const cleanName = name.replace(/^\/+/, '');
  return `${base}${cleanName}`;
}

/** Full object key for an entry inside `dir`. Folders get a trailing slash. */
export function entryPath(dir: string, name: string, isFolder = false): string {
  const joined = joinDir(dir, name);
  if (!isFolder) return joined;
  return normalizeDirPath(joined);
}

/** Final path segment (trailing slash stripped). */
export function baseName(path: string): string {
  const clean = normalizeKeyPath(path);
  const trimmed = clean.endsWith('/') ? clean.slice(0, -1) : clean;
  if (trimmed === '') return '';
  const index = trimmed.lastIndexOf('/');
  return index === -1 ? trimmed : trimmed.slice(index + 1);
}

/**
 * Parent directory prefix of a file or directory path.
 * "a/b/" -> "a/", "a/b/c.txt" -> "a/b/", "a/" -> "", "a.txt" -> "", "" -> "".
 */
export function parentDir(path: string): string {
  const clean = normalizeKeyPath(path);
  if (clean === '') return '';
  const isDir = clean.endsWith('/');
  const body = isDir ? clean.slice(0, -1) : clean;
  const index = body.lastIndexOf('/');
  if (index === -1) return '';
  return body.slice(0, index + 1);
}

/**
 * Breadcrumb trail for a directory path, or a file path via its parent directory.
 * Always starts with `{ label: 'Root', path: '' }`. Every crumb path is a
 * normalized directory prefix ("" for root, trailing "/" otherwise).
 */
export function crumbTrail(path: string): Crumb[] {
  let clean = normalizeKeyPath(path);
  if (clean !== '' && !clean.endsWith('/')) clean = parentDir(clean);
  const crumbs: Crumb[] = [{ label: 'Root', path: '' }];
  if (clean === '') return crumbs;
  const body = clean.endsWith('/') ? clean.slice(0, -1) : clean;
  const segments = body.split('/').filter((segment) => segment !== '');
  let acc = '';
  for (const segment of segments) {
    acc += `${segment}/`;
    crumbs.push({ label: segment, path: acc });
  }
  return crumbs;
}

/**
 * Validate a single user-created entry name. Returns an error message or null.
 * Rules: non-empty (trimmed), no "/", not "." / "..", not the reserved ".keep".
 */
export function validateEntryName(name: string): string | null {
  if (typeof name !== 'string' || name.trim() === '') return 'Name is required';
  if (name.includes('/')) return 'Name cannot contain /';
  if (name === '.' || name === '..') return 'Invalid name';
  if (name === KEEP_MARKER) return 'This name is reserved';
  if (/[\u0000-\u001f]/.test(name)) return 'Name contains invalid characters';
  return null;
}

/** Object key of the zero-byte marker that represents a folder: `<dir><name>/.keep`. */
export function markerKey(dir: string, name: string): string {
  return `${normalizeDirPath(dir)}${name}/${KEEP_MARKER}`;
}

/** Normalize free-form folder path input (leading slashes dropped, trailing slash added). */
export function normalizeDirInput(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+/, '');
  if (trimmed === '') return '';
  const parts = trimmed.split('/').filter((part) => part !== '');
  return parts.length === 0 ? '' : `${parts.join('/')}/`;
}

/**
 * Validate a typed destination folder path. Returns the normalized directory
 * prefix ("" for root, trailing "/" otherwise) or an error.
 */
export function validateTargetDirInput(raw: string): { dir: string; error: string | null } {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '/') return { dir: '', error: null };
  const body = trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
  const parts = body.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      return { dir: '', error: 'Folder path is not valid' };
    }
    if (part === KEEP_MARKER) {
      return { dir: '', error: 'Folder path is not valid' };
    }
  }
  return { dir: `${parts.join('/')}/`, error: null };
}

// ---- Visibility & sorting -------------------------------------------------

/** `.keep` is always hidden. Other dot-entries are hidden unless `showHidden` is true. */
export function isEntryVisible(entry: Pick<FileEntry, 'name'>, showHidden: boolean): boolean {
  if (entry.name === KEEP_MARKER) return false;
  if (!showHidden && entry.name.startsWith('.')) return false;
  return true;
}

export function filterVisibleEntries(
  entries: readonly FileEntry[],
  showHidden: boolean,
): FileEntry[] {
  return entries.filter((entry) => isEntryVisible(entry, showHidden));
}

function compareNames(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function uploadedValue(entry: FileEntry): number | null {
  if (typeof entry.uploaded !== 'string' || entry.uploaded.trim() === '') return null;
  const parsed = Date.parse(entry.uploaded);
  return Number.isFinite(parsed) ? parsed : null;
}

function sizeValue(entry: FileEntry): number | null {
  if (typeof entry.size !== 'number' || !Number.isFinite(entry.size)) return null;
  return entry.size;
}

/**
 * Compare two entries for display. Folders ALWAYS sort before files (in both
 * directions). Within a group: name is case-insensitive, uploaded/size are
 * numeric. Entries missing the compared value sort last and keep their input
 * order among themselves.
 */
export function compareEntries(
  a: FileEntry,
  b: FileEntry,
  key: SortKey,
  dir: SortDir = 'asc',
): number {
  if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
  const sign = dir === 'desc' ? -1 : 1;
  if (key === 'name') return sign * compareNames(a.name, b.name);
  if (key === 'uploaded') {
    const av = uploadedValue(a);
    const bv = uploadedValue(b);
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    if (av !== bv) return sign * (av - bv);
    return compareNames(a.name, b.name);
  }
  const av = sizeValue(a);
  const bv = sizeValue(b);
  if (av === null && bv === null) return 0;
  if (av === null) return 1;
  if (bv === null) return -1;
  if (av !== bv) return sign * (av - bv);
  return compareNames(a.name, b.name);
}

/** Sort a copy of `entries`. The sort is stable (modern JS engines). */
export function sortEntries(
  entries: readonly FileEntry[],
  key: SortKey,
  dir: SortDir = 'asc',
): FileEntry[] {
  return [...entries].sort((a, b) => compareEntries(a, b, key, dir));
}

export type VisibleOptions = {
  sortKey: SortKey;
  sortDir?: SortDir;
  showHidden?: boolean;
};

/** Filter (hidden + `.keep`) and sort the listing for display. */
export function visibleEntries(
  entries: readonly FileEntry[],
  opts: VisibleOptions,
): FileEntry[] {
  return sortEntries(
    filterVisibleEntries(entries, opts.showHidden === true),
    opts.sortKey,
    opts.sortDir ?? 'asc',
  );
}

/** Append `incoming` to `existing`, skipping entries whose key already exists. */
export function appendUniqueEntries(
  existing: readonly FileEntry[],
  incoming: readonly FileEntry[],
): FileEntry[] {
  const seen = new Set(existing.map((entry) => entry.key));
  const out = [...existing];
  for (const entry of incoming) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

// ---- Selection ------------------------------------------------------------

export function toggleSelected(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
}

export function selectSingle(id: string): string[] {
  return [id];
}

/** Ids between anchor (inclusive) and target (inclusive) in visible order. */
export function rangeIds(
  visible: readonly string[],
  anchorId: string | null,
  targetId: string,
): string[] {
  const a = anchorId === null ? -1 : visible.indexOf(anchorId);
  const b = visible.indexOf(targetId);
  if (b === -1) return [];
  if (a === -1) return [targetId];
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return visible.slice(lo, hi + 1);
}

/**
 * Shift-range selection over visible order. Without `additive`, replaces the
 * selection with the range. With `additive`, unions the range into it.
 */
export function selectRange(
  visible: readonly string[],
  anchorId: string | null,
  targetId: string,
  selected: readonly string[] = [],
  additive = false,
): string[] {
  const range = rangeIds(visible, anchorId, targetId);
  if (!additive) return range;
  const out = [...selected];
  for (const id of range) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function selectAll(visible: readonly string[]): string[] {
  return [...visible];
}

/** Selected entries in the order of `entries` (visible order). */
export function selectedEntries<T extends Pick<FileEntry, 'key'>>(
  entries: readonly T[],
  selected: readonly string[],
): T[] {
  if (selected.length === 0) return [];
  const wanted = new Set(selected);
  return entries.filter((entry) => wanted.has(entry.key));
}

/** Selected ids in the order of `entries` (visible order). */
export function selectedIds(
  entries: readonly Pick<FileEntry, 'key'>[],
  selected: readonly string[],
): string[] {
  if (selected.length === 0) return [];
  const wanted = new Set(selected);
  return entries.filter((entry) => wanted.has(entry.key)).map((entry) => entry.key);
}

/** Drop selected ids that are no longer present in `visibleIds`. */
export function pruneSelection(
  selected: readonly string[],
  visibleIds: readonly string[],
): string[] {
  const visible = new Set(visibleIds);
  return selected.filter((id) => visible.has(id));
}

// ---- Move plans -----------------------------------------------------------

/**
 * Compute valid move plans for moving selected entries into `targetDir`.
 * Skips: same-parent no-ops, moving a folder into itself or a descendant,
 * identical destinations, and duplicates. Folder destinations keep a trailing
 * slash.
 */
export function planSelectedMoves(
  entries: readonly FileEntry[],
  targetDirRaw: string,
): MovePlan[] {
  const targetDir = normalizeDirPath(targetDirRaw);
  const plans: MovePlan[] = [];
  const seenFrom = new Set<string>();
  const seenTo = new Set<string>();
  for (const entry of entries) {
    const isFolder = entry.isFolder;
    const from = isFolder ? normalizeDirPath(entry.key) : normalizeKeyPath(entry.key);
    if (from === '' || seenFrom.has(from)) continue;
    if (parentDir(from) === targetDir) continue; // already in target folder
    if (isFolder && (targetDir === from || targetDir.startsWith(from))) continue; // self/descendant
    const to = `${joinDir(targetDir, entry.name)}${isFolder ? '/' : ''}`;
    if (to === from || seenTo.has(to)) continue;
    seenFrom.add(from);
    seenTo.add(to);
    plans.push({ from, to, isFolder });
  }
  return plans;
}

// ---- Server batch orchestration helpers -----------------------------------

/**
 * Split object keys into request batches of at most `size` entries (default
 * MAX_DELETE_KEYS). Preserves order. An empty input returns an empty array.
 */
export function chunkKeys(
  keys: readonly string[],
  size: number = MAX_DELETE_KEYS,
): string[][] {
  if (!Number.isFinite(size) || size < 1) {
    throw new RangeError('Chunk size must be a positive number');
  }
  const step = Math.floor(size);
  const out: string[][] = [];
  for (let i = 0; i < keys.length; i += step) {
    out.push(keys.slice(i, i + step));
  }
  return out;
}

/**
 * Map server `moved` entries to reverse moves for undo: swaps `from`/`to` and
 * reverses the order so later moves are undone first.
 */
export function reverseMoveEntries(
  moved: readonly Pick<FileMoveEntry, 'from' | 'to'>[],
): FileMoveEntry[] {
  return [...moved].reverse().map((entry) => ({ from: entry.to, to: entry.from }));
}

/**
 * Split selected entries into file object keys (for one batched deleteKeys
 * call) and folder prefixes (normalized with a trailing slash, for
 * paginated deletePrefix calls). Preserves order and drops duplicates.
 */
export function deleteTargetsByKind(
  entries: readonly Pick<FileEntry, 'key' | 'isFolder'>[],
): { fileKeys: string[]; folderPrefixes: string[] } {
  const fileKeys: string[] = [];
  const folderPrefixes: string[] = [];
  const seenFiles = new Set<string>();
  const seenFolders = new Set<string>();
  for (const entry of entries) {
    if (entry.isFolder) {
      const prefix = normalizeDirPath(entry.key);
      if (prefix === '' || seenFolders.has(prefix)) continue;
      seenFolders.add(prefix);
      folderPrefixes.push(prefix);
    } else {
      const key = normalizeKeyPath(entry.key);
      if (key === '' || seenFiles.has(key)) continue;
      seenFiles.add(key);
      fileKeys.push(key);
    }
  }
  return { fileKeys, folderPrefixes };
}

// ---- Entry presentation ---------------------------------------------------

const IMAGE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif',
]);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus']);
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'yaml', 'yml',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'html', 'htm', 'css', 'scss', 'less',
  'log', 'ini', 'toml', 'conf',
]);
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar']);

function kindFromContentType(raw: string | undefined): FileKind | null {
  if (typeof raw !== 'string') return null;
  const ct = (raw.split(';')[0] ?? '').trim().toLowerCase();
  if (ct === '' || ct === 'application/octet-stream') return null;
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct === 'application/pdf') return 'pdf';
  if (
    ct.startsWith('text/') ||
    ct === 'application/json' ||
    ct === 'application/xml' ||
    ct === 'application/javascript' ||
    ct === 'application/x-javascript'
  ) {
    return 'text';
  }
  if (
    ct === 'application/zip' ||
    ct === 'application/x-zip-compressed' ||
    ct === 'application/gzip' ||
    ct === 'application/x-gzip' ||
    ct === 'application/x-tar' ||
    ct === 'application/x-bzip2' ||
    ct === 'application/x-xz' ||
    ct === 'application/x-7z-compressed' ||
    ct === 'application/vnd.rar' ||
    ct === 'application/x-rar-compressed'
  ) {
    return 'archive';
  }
  return null;
}

function kindFromExtension(name: string): FileKind | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (TEXT_EXTS.has(ext)) return 'text';
  if (ARCHIVE_EXTS.has(ext)) return 'archive';
  return null;
}

/** Classify a file for icon/preview purposes by content type, then extension. */
export function fileKind(entry: Pick<FileEntry, 'name'> & { contentType?: string }): FileKind {
  return kindFromContentType(entry.contentType) ?? kindFromExtension(entry.name) ?? 'other';
}

/** Icon name (see components/Icon.svelte) for a folder or file entry. */
export function entryIcon(entry: Pick<FileEntry, 'name' | 'isFolder'> & { contentType?: string }): string {
  if (entry.isFolder) return 'folder';
  switch (fileKind(entry)) {
    case 'image':
      return 'image';
    case 'video':
      return 'video';
    case 'audio':
      return 'audio';
    case 'text':
      return 'text';
    case 'pdf':
      return 'pdf';
    case 'archive':
      return 'archive';
    default:
      return 'file';
  }
}

export function kindLabel(kind: FileKind): string {
  switch (kind) {
    case 'image':
      return 'Image';
    case 'video':
      return 'Video';
    case 'audio':
      return 'Audio';
    case 'text':
      return 'Text';
    case 'pdf':
      return 'PDF';
    case 'archive':
      return 'Archive';
    default:
      return 'File';
  }
}

/** Human type label for the list view's Type column. */
export function entryTypeLabel(
  entry: Pick<FileEntry, 'name' | 'isFolder'> & { contentType?: string },
): string {
  if (entry.isFolder) return 'Folder';
  return kindLabel(fileKind(entry));
}

/** True when a text file may be fetched for the preview dialog (size cap). */
export function isTextPreviewable(
  entry: Pick<FileEntry, 'name'> & { size?: number; contentType?: string },
): boolean {
  if (fileKind(entry) !== 'text') return false;
  if (typeof entry.size === 'number' && Number.isFinite(entry.size)) {
    return entry.size <= TEXT_PREVIEW_MAX_BYTES;
  }
  return true;
}

export function entrySizeLabel(entry: Pick<FileEntry, 'isFolder' | 'size'>): string {
  if (entry.isFolder) return 'N/A';
  return formatBytes(entry.size);
}

export function entryDateLabel(entry: Pick<FileEntry, 'uploaded'>): string {
  return formatDate(entry.uploaded ?? null);
}
