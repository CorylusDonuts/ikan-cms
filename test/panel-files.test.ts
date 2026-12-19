import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KEEP_MARKER,
  MAX_DELETE_KEYS,
  TEXT_PREVIEW_MAX_BYTES,
  anyFolderAction,
  appendUniqueEntries,
  baseName,
  chunkKeys,
  compareEntries,
  crumbTrail,
  deleteTargetsByKind,
  entryDateLabel,
  entryIcon,
  entryPath,
  entrySizeLabel,
  entryTypeLabel,
  fileKind,
  filterVisibleEntries,
  isDirPath,
  isEntryVisible,
  isTextPreviewable,
  joinDir,
  kindLabel,
  markerKey,
  normalizeDirInput,
  normalizeDirPath,
  normalizeKeyPath,
  parentDir,
  planSelectedMoves,
  pruneSelection,
  reverseMoveEntries,
  rangeIds,
  selectAll,
  selectRange,
  selectSingle,
  selectedEntries,
  selectedIds,
  sortEntries,
  toggleSelected,
  validateEntryName,
  validateTargetDirInput,
  visibleEntries,
} from '../src/panel/lib/files-state.ts';
import type { Action, FileEntry, RolePermissions } from '../src/types.ts';

function folder(name: string, dir = ''): FileEntry {
  const key = `${dir}${name}/`;
  return { name, key, isFolder: true };
}

function file(
  name: string,
  opts: { dir?: string; size?: number; uploaded?: string; etag?: string; contentType?: string } = {},
): FileEntry {
  const entry: FileEntry = {
    name,
    key: `${opts.dir ?? ''}${name}`,
    isFolder: false,
  };
  if (opts.size !== undefined) entry.size = opts.size;
  if (opts.uploaded !== undefined) entry.uploaded = opts.uploaded;
  if (opts.etag !== undefined) entry.etag = opts.etag;
  if (opts.contentType !== undefined) entry.contentType = opts.contentType;
  return entry;
}

test('permissions: anyFolderAction checks every rule including wildcard', () => {
  const perms = (folders: Record<string, Action[]>): RolePermissions => ({
    tables: {},
    folders,
  });
  assert.equal(anyFolderAction(perms({}), 'write'), false);
  assert.equal(anyFolderAction(perms({ 'docs/': ['read'] }), 'write'), false);
  assert.equal(
    anyFolderAction(perms({ 'docs/': ['read'], 'media/': ['read', 'write'] }), 'write'),
    true,
  );
  assert.equal(anyFolderAction(perms({ '*': ['read'] }), 'read'), true);
  assert.equal(anyFolderAction(perms({ '*': ['read'] }), 'write'), false);
  assert.equal(anyFolderAction(perms({ '*': ['write'] }), 'write'), true);
  assert.equal(anyFolderAction(perms({ '*': ['read'], 'docs/': ['delete'] }), 'delete'), true);
  assert.equal(anyFolderAction(perms({ 'docs/': [] }), 'read'), false);
  assert.equal(anyFolderAction({ folders: {} }, 'read'), false);
  assert.equal(anyFolderAction(null, 'read'), false);
  assert.equal(anyFolderAction(undefined, 'read'), false);
});

test('paths: normalize, join, baseName, parentDir, isDirPath, entryPath', () => {
  assert.equal(normalizeKeyPath('//docs/a.txt'), 'docs/a.txt');
  assert.equal(normalizeKeyPath(''), '');
  assert.equal(normalizeDirPath(''), '');
  assert.equal(normalizeDirPath('docs'), 'docs/');
  assert.equal(normalizeDirPath('docs/'), 'docs/');
  assert.equal(normalizeDirPath('/docs/sub'), 'docs/sub/');

  assert.equal(isDirPath(''), true);
  assert.equal(isDirPath('docs/'), true);
  assert.equal(isDirPath('docs/a.txt'), false);
  assert.equal(isDirPath('docs'), false);

  assert.equal(joinDir('', 'a.txt'), 'a.txt');
  assert.equal(joinDir('docs', 'a.txt'), 'docs/a.txt');
  assert.equal(joinDir('docs/', 'a.txt'), 'docs/a.txt');
  assert.equal(joinDir('/docs/', '/a.txt'), 'docs/a.txt');
  assert.equal(joinDir('docs', 'sub'), 'docs/sub');
  assert.equal(entryPath('docs', 'sub', true), 'docs/sub/');
  assert.equal(entryPath('', 'sub', true), 'sub/');
  assert.equal(entryPath('docs', 'a.txt'), 'docs/a.txt');

  assert.equal(baseName(''), '');
  assert.equal(baseName('a.txt'), 'a.txt');
  assert.equal(baseName('docs/'), 'docs');
  assert.equal(baseName('docs/sub/'), 'sub');
  assert.equal(baseName('docs/sub/a.txt'), 'a.txt');
  assert.equal(baseName('/docs/a.txt'), 'a.txt');

  assert.equal(parentDir(''), '');
  assert.equal(parentDir('a.txt'), '');
  assert.equal(parentDir('a/'), '');
  assert.equal(parentDir('docs/a.txt'), 'docs/');
  assert.equal(parentDir('docs/sub/'), 'docs/');
  assert.equal(parentDir('docs/sub/a.txt'), 'docs/sub/');
  assert.equal(parentDir('/docs/a.txt'), 'docs/');
});

test('crumbs: root, nested directories, trailing slash and file-path input', () => {
  assert.deepEqual(crumbTrail(''), [{ label: 'Root', path: '' }]);
  assert.deepEqual(crumbTrail('/'), [{ label: 'Root', path: '' }]);
  assert.deepEqual(crumbTrail('docs/'), [
    { label: 'Root', path: '' },
    { label: 'docs', path: 'docs/' },
  ]);
  assert.deepEqual(crumbTrail('docs/sub/'), [
    { label: 'Root', path: '' },
    { label: 'docs', path: 'docs/' },
    { label: 'sub', path: 'docs/sub/' },
  ]);
  // File path input trails to its parent directory.
  assert.deepEqual(crumbTrail('docs/sub/file.txt'), [
    { label: 'Root', path: '' },
    { label: 'docs', path: 'docs/' },
    { label: 'sub', path: 'docs/sub/' },
  ]);
});

test('names: validateEntryName rejects empty, slash, dot segments and .keep', () => {
  assert.equal(validateEntryName(''), 'Name is required');
  assert.equal(validateEntryName('   '), 'Name is required');
  assert.equal(validateEntryName('a/b'), 'Name cannot contain /');
  assert.equal(validateEntryName('/a'), 'Name cannot contain /');
  assert.equal(validateEntryName('.'), 'Invalid name');
  assert.equal(validateEntryName('..'), 'Invalid name');
  assert.equal(validateEntryName('.keep'), 'This name is reserved');
  assert.equal(validateEntryName('.hidden'), null);
  assert.equal(validateEntryName('hello world.txt'), null);
  assert.equal(validateEntryName('日本語.txt'), null);
  assert.equal(validateEntryName('a\tb'), 'Name contains invalid characters');
});

test('markerKey builds the folder marker key', () => {
  assert.equal(markerKey('', 'docs'), 'docs/.keep');
  assert.equal(markerKey('docs/', 'sub'), 'docs/sub/.keep');
  assert.equal(markerKey('docs', 'sub'), 'docs/sub/.keep');
  assert.equal(KEEP_MARKER, '.keep');
});

test('dir input: normalizeDirInput and validateTargetDirInput', () => {
  assert.equal(normalizeDirInput(''), '');
  assert.equal(normalizeDirInput('   '), '');
  assert.equal(normalizeDirInput('/'), '');
  assert.equal(normalizeDirInput('docs'), 'docs/');
  assert.equal(normalizeDirInput('/docs/sub/'), 'docs/sub/');
  assert.equal(normalizeDirInput('docs//sub'), 'docs/sub/');

  assert.deepEqual(validateTargetDirInput(''), { dir: '', error: null });
  assert.deepEqual(validateTargetDirInput(' / '), { dir: '', error: null });
  assert.deepEqual(validateTargetDirInput('docs'), { dir: 'docs/', error: null });
  assert.deepEqual(validateTargetDirInput('docs/sub/'), { dir: 'docs/sub/', error: null });
  const dot = validateTargetDirInput('docs/../secret');
  assert.equal(dot.dir, '');
  assert.notEqual(dot.error, null);
  const dotSeg = validateTargetDirInput('./docs');
  assert.notEqual(dotSeg.error, null);
  const keep = validateTargetDirInput('docs/.keep/x');
  assert.notEqual(keep.error, null);
});

test('sorting: folders always before files, name is case-insensitive with stable tiebreak', () => {
  const entries = [
    file('b.txt'),
    folder('zeta'),
    file('A.txt'),
    folder('alpha'),
    file('a.txt'),
    folder('Beta'),
  ];
  const asc = sortEntries(entries, 'name', 'asc').map((e) => e.key);
  // Folders: alpha, Beta, zeta. Files: A.txt, a.txt (A<a tiebreak), b.txt.
  assert.deepEqual(asc, ['alpha/', 'Beta/', 'zeta/', 'A.txt', 'a.txt', 'b.txt']);
  const desc = sortEntries(entries, 'name', 'desc').map((e) => e.key);
  assert.deepEqual(desc, ['zeta/', 'Beta/', 'alpha/', 'b.txt', 'a.txt', 'A.txt']);
});

test('sorting: uploaded asc/desc numeric, missing/invalid last preserving input order', () => {
  const entries = [
    file('old.txt', { uploaded: '2026-01-01T00:00:00Z' }),
    file('nodate1.txt'),
    file('new.txt', { uploaded: '2026-03-01T00:00:00Z' }),
    file('baddate.txt', { uploaded: 'not-a-date' }),
    file('mid.txt', { uploaded: '2026-02-01T00:00:00Z' }),
    folder('dir'),
  ];
  const asc = sortEntries(entries, 'uploaded', 'asc').map((e) => e.name);
  assert.deepEqual(asc, ['dir', 'old.txt', 'mid.txt', 'new.txt', 'nodate1.txt', 'baddate.txt']);
  const desc = sortEntries(entries, 'uploaded', 'desc').map((e) => e.name);
  assert.deepEqual(desc, ['dir', 'new.txt', 'mid.txt', 'old.txt', 'nodate1.txt', 'baddate.txt']);
});

test('sorting: size asc/desc numeric, missing size last preserving input order', () => {
  const entries = [
    file('big.bin', { size: 1000 }),
    file('nosize1.bin'),
    file('small.bin', { size: 10 }),
    file('nosize2.bin'),
    file('mid.bin', { size: 100 }),
    folder('dir'),
  ];
  const asc = sortEntries(entries, 'size', 'asc').map((e) => e.name);
  assert.deepEqual(asc, ['dir', 'small.bin', 'mid.bin', 'big.bin', 'nosize1.bin', 'nosize2.bin']);
  const desc = sortEntries(entries, 'size', 'desc').map((e) => e.name);
  assert.deepEqual(desc, ['dir', 'big.bin', 'mid.bin', 'small.bin', 'nosize1.bin', 'nosize2.bin']);
});

test('compareEntries: equal dates/size tie-break by name, folder-vs-file always folder first', () => {
  const a = file('a.txt', { uploaded: '2026-01-01T00:00:00Z', size: 5 });
  const b = file('b.txt', { uploaded: '2026-01-01T00:00:00Z', size: 5 });
  assert.ok(compareEntries(a, b, 'uploaded', 'asc') < 0);
  assert.ok(compareEntries(a, b, 'size', 'asc') < 0);
  const dir = folder('z');
  assert.ok(compareEntries(dir, a, 'name', 'desc') < 0);
  assert.ok(compareEntries(a, dir, 'size', 'asc') > 0);
});

test('hidden filtering: dot entries hidden unless showHidden, .keep ALWAYS hidden', () => {
  const entries = [
    folder('docs'),
    folder('.git'),
    file('.env'),
    file('.keep', { dir: 'docs/' }),
    file('note.txt'),
  ];
  assert.deepEqual(
    filterVisibleEntries(entries, false).map((e) => e.key),
    ['docs/', 'note.txt'],
  );
  assert.deepEqual(
    filterVisibleEntries(entries, true).map((e) => e.key),
    ['docs/', '.git/', '.env', 'note.txt'],
  );
  assert.equal(isEntryVisible({ name: '.keep' }, true), false);
  assert.equal(isEntryVisible({ name: '.hidden' }, true), true);
  assert.equal(isEntryVisible({ name: '.hidden' }, false), false);
  assert.equal(isEntryVisible({ name: 'visible' }, false), true);
});

test('visibleEntries combines filtering and sorting', () => {
  const entries = [
    file('b.txt', { size: 20 }),
    folder('z'),
    file('.hidden', { size: 1 }),
    file('a.txt', { size: 30 }),
    file('.keep', { size: 0 }),
  ];
  assert.deepEqual(
    visibleEntries(entries, { sortKey: 'name', sortDir: 'asc' }).map((e) => e.key),
    ['z/', 'a.txt', 'b.txt'],
  );
  assert.deepEqual(
    visibleEntries(entries, { sortKey: 'size', sortDir: 'desc', showHidden: true }).map((e) => e.key),
    ['z/', 'a.txt', 'b.txt', '.hidden'],
  );
});

test('appendUniqueEntries dedupes by key preserving order', () => {
  const first = [file('a.txt'), folder('dir')];
  const second = [file('a.txt'), file('b.txt'), folder('dir')];
  assert.deepEqual(
    appendUniqueEntries(first, second).map((e) => e.key),
    ['a.txt', 'dir/', 'b.txt'],
  );
  assert.deepEqual(appendUniqueEntries([], second).map((e) => e.key), second.map((e) => e.key));
});

test('selection: toggle, single, selectAll, range (forward/backward/additive/missing anchor)', () => {
  assert.deepEqual(toggleSelected(['a', 'b'], 'c'), ['a', 'b', 'c']);
  assert.deepEqual(toggleSelected(['a', 'b'], 'a'), ['b']);
  assert.deepEqual(selectSingle('x'), ['x']);
  assert.deepEqual(selectAll(['a', 'b', 'c']), ['a', 'b', 'c']);

  const visible = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(rangeIds(visible, 'b', 'd'), ['b', 'c', 'd']);
  assert.deepEqual(rangeIds(visible, 'd', 'b'), ['b', 'c', 'd']);
  assert.deepEqual(rangeIds(visible, 'c', 'c'), ['c']);
  assert.deepEqual(rangeIds(visible, 'z', 'c'), ['c']);
  assert.deepEqual(rangeIds(visible, null, 'c'), ['c']);
  assert.deepEqual(rangeIds(visible, 'b', 'z'), []);

  assert.deepEqual(selectRange(visible, 'b', 'd', ['a']), ['b', 'c', 'd']);
  assert.deepEqual(selectRange(visible, 'b', 'd', ['a'], true), ['a', 'b', 'c', 'd']);
  assert.deepEqual(selectRange(visible, 'b', 'b', ['a', 'b', 'c'], true), ['a', 'b', 'c']);
});

test('selection: selectedEntries/selectedIds return visible order, prune drops missing', () => {
  const entries = [file('a.txt'), file('b.txt'), file('c.txt')];
  assert.deepEqual(
    selectedEntries(entries, ['c.txt', 'a.txt']).map((e) => e.key),
    ['a.txt', 'c.txt'],
  );
  assert.deepEqual(selectedIds(entries, ['c.txt', 'a.txt']), ['a.txt', 'c.txt']);
  assert.deepEqual(selectedEntries(entries, []), []);
  assert.deepEqual(pruneSelection(['a.txt', 'gone.txt', 'c.txt'], ['c.txt', 'a.txt']), ['a.txt', 'c.txt']);
});

test('planSelectedMoves: same-parent skip for files and folders inside target', () => {
  const entries = [
    folder('docs', ''),
    file('a.txt', { dir: 'docs/' }),
    folder('sub', 'docs/'),
  ];
  // Moving within the same parent is a no-op for everything.
  assert.deepEqual(planSelectedMoves(entries, 'docs/'), []);
  // Root-level folder moved to root is already there.
  assert.deepEqual(planSelectedMoves([folder('docs')], ''), []);
  // Nested folder moved up to docs/ is already there.
  assert.deepEqual(planSelectedMoves([folder('sub', 'docs/')], 'docs/'), []);
});

test('planSelectedMoves: detailed cases', () => {
  // Folder into a different folder gets trailing slash.
  const plans = planSelectedMoves(
    [folder('sub', 'docs/'), file('a.txt', { dir: 'docs/' })],
    'other/',
  );
  assert.deepEqual(plans, [
    { from: 'docs/sub/', to: 'other/sub/', isFolder: true },
    { from: 'docs/a.txt', to: 'other/a.txt', isFolder: false },
  ]);

  // Move to root.
  const toRoot = planSelectedMoves([file('a.txt', { dir: 'docs/' })], '');
  assert.deepEqual(toRoot, [{ from: 'docs/a.txt', to: 'a.txt', isFolder: false }]);

  // Moving a folder into itself or a descendant is skipped.
  const self = planSelectedMoves(
    [folder('docs'), file('x.txt', { dir: 'docs/' })],
    'docs/',
  );
  assert.deepEqual(self, []);
  const descendant = planSelectedMoves([folder('docs')], 'docs/sub/');
  assert.deepEqual(descendant, []);
  const direct = planSelectedMoves([folder('docs')], 'docs/');
  assert.deepEqual(direct, []);

  // Sibling file can still move into the selected folder's subdirectory.
  const mixed = planSelectedMoves(
    [folder('docs'), file('top.txt')],
    'docs/sub/',
  );
  assert.deepEqual(mixed, [{ from: 'top.txt', to: 'docs/sub/top.txt', isFolder: false }]);

  // Duplicates (same key repeated) are deduped. Duplicate destinations too.
  const dupEntries = [file('a.txt', { dir: 'docs/' }), file('a.txt', { dir: 'docs/' })];
  const deduped = planSelectedMoves(dupEntries, 'other/');
  assert.deepEqual(deduped, [{ from: 'docs/a.txt', to: 'other/a.txt', isFolder: false }]);

  // Same-parent entries skipped while other entries move.
  const partial = planSelectedMoves(
    [file('here.txt', { dir: 'docs/' }), file('there.txt', { dir: 'other/' })],
    'docs/',
  );
  assert.deepEqual(partial, [{ from: 'other/there.txt', to: 'docs/there.txt', isFolder: false }]);
});

test('chunkKeys: splits into batches of max 1000 by default, preserving order', () => {
  assert.equal(MAX_DELETE_KEYS, 1000);
  assert.deepEqual(chunkKeys([]), []);
  assert.deepEqual(chunkKeys(['a', 'b']), [['a', 'b']]);
  const many = Array.from({ length: 2500 }, (_, i) => `k${i}`);
  const batches = chunkKeys(many);
  assert.equal(batches.length, 3);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [1000, 1000, 500],
  );
  assert.deepEqual(batches.flat(), many);
  assert.deepEqual(chunkKeys(['a', 'b', 'c'], 2), [['a', 'b'], ['c']]);
  assert.throws(() => chunkKeys(['a'], 0), RangeError);
});

test('reverseMoveEntries: swaps from/to and reverses order for undo', () => {
  assert.deepEqual(reverseMoveEntries([]), []);
  assert.deepEqual(
    reverseMoveEntries([
      { from: 'docs/a.txt', to: 'archive/a.txt' },
      { from: 'docs/b.txt', to: 'archive/b.txt' },
    ]),
    [
      { from: 'archive/b.txt', to: 'docs/b.txt' },
      { from: 'archive/a.txt', to: 'docs/a.txt' },
    ],
  );
});

test('deleteTargetsByKind: separates files/folders, normalizes prefixes, dedupes', () => {
  const entries = [
    { key: 'docs/', isFolder: true },
    { key: 'a.txt', isFolder: false },
    { key: 'docs/sub', isFolder: true },
    { key: 'b.txt', isFolder: false },
    { key: 'a.txt', isFolder: false },
    { key: '/docs/', isFolder: true },
  ];
  assert.deepEqual(deleteTargetsByKind(entries), {
    fileKeys: ['a.txt', 'b.txt'],
    folderPrefixes: ['docs/', 'docs/sub/'],
  });
  assert.deepEqual(deleteTargetsByKind([]), { fileKeys: [], folderPrefixes: [] });
  // Root folder prefixes are ignored rather than treated as "delete everything".
  assert.deepEqual(deleteTargetsByKind([{ key: '', isFolder: true }]), {
    fileKeys: [],
    folderPrefixes: [],
  });
});

test('fileKind: content type first, extension fallback, unknown -> other', () => {
  assert.equal(fileKind({ name: 'blob.bin', contentType: 'image/png' }), 'image');
  assert.equal(fileKind({ name: 'blob', contentType: 'video/mp4' }), 'video');
  assert.equal(fileKind({ name: 'blob', contentType: 'audio/mpeg' }), 'audio');
  assert.equal(fileKind({ name: 'blob', contentType: 'application/pdf' }), 'pdf');
  assert.equal(fileKind({ name: 'blob', contentType: 'text/plain; charset=utf-8' }), 'text');
  assert.equal(fileKind({ name: 'blob', contentType: 'application/json' }), 'text');
  assert.equal(fileKind({ name: 'blob', contentType: 'application/zip' }), 'archive');
  // Generic/missing content type falls back to the extension.
  assert.equal(fileKind({ name: 'photo.JPG', contentType: 'application/octet-stream' }), 'image');
  assert.equal(fileKind({ name: 'clip.webm' }), 'video');
  assert.equal(fileKind({ name: 'song.flac' }), 'audio');
  assert.equal(fileKind({ name: 'readme.md' }), 'text');
  assert.equal(fileKind({ name: 'doc.pdf' }), 'pdf');
  assert.equal(fileKind({ name: 'bundle.tar.gz' }), 'archive');
  assert.equal(fileKind({ name: 'noext' }), 'other');
  assert.equal(fileKind({ name: '.env' }), 'other');
  assert.equal(fileKind({ name: 'unknown.xyz' }), 'other');
});

test('entryIcon, kindLabel, entryTypeLabel', () => {
  assert.equal(entryIcon(folder('docs')), 'folder');
  assert.equal(entryIcon(file('a.png')), 'image');
  assert.equal(entryIcon(file('a.mp4')), 'video');
  assert.equal(entryIcon(file('a.mp3')), 'audio');
  assert.equal(entryIcon(file('a.txt')), 'text');
  assert.equal(entryIcon(file('a.pdf')), 'pdf');
  assert.equal(entryIcon(file('a.zip')), 'archive');
  assert.equal(entryIcon(file('a.xyz')), 'file');
  assert.equal(kindLabel('image'), 'Image');
  assert.equal(kindLabel('other'), 'File');
  assert.equal(entryTypeLabel(folder('docs')), 'Folder');
  assert.equal(entryTypeLabel(file('a.txt')), 'Text');
  assert.equal(entryTypeLabel(file('a.xyz')), 'File');
});

test('text preview cap: isTextPreviewable checks kind and 256 KiB size limit', () => {
  assert.equal(TEXT_PREVIEW_MAX_BYTES, 256 * 1024);
  assert.equal(isTextPreviewable(file('a.txt', { size: 0 })), true);
  assert.equal(isTextPreviewable(file('a.txt', { size: TEXT_PREVIEW_MAX_BYTES })), true);
  assert.equal(isTextPreviewable(file('a.txt', { size: TEXT_PREVIEW_MAX_BYTES + 1 })), false);
  assert.equal(isTextPreviewable(file('a.txt')), true);
  assert.equal(isTextPreviewable(file('a.png', { size: 10 })), false);
});

test('entrySizeLabel and entryDateLabel', () => {
  assert.equal(entrySizeLabel(folder('docs')), 'N/A');
  assert.equal(entrySizeLabel(file('a.txt', { size: 0 })), '0 B');
  assert.equal(entrySizeLabel(file('a.txt', { size: 1536 })), '1.5 KB');
  assert.equal(entrySizeLabel(file('a.txt')), 'N/A');
  assert.equal(entryDateLabel(file('a.txt', { uploaded: '2026-01-02T03:04:00Z' })), '2026-01-02 03:04');
  assert.equal(entryDateLabel(file('a.txt')), 'N/A');
  assert.equal(entryDateLabel(file('a.txt', { uploaded: 'nope' })), 'N/A');
});
