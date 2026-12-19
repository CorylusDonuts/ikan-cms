<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import ConfirmDialog from '../components/ConfirmDialog.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import Spinner from '../components/Spinner.svelte';
  import FileFAB from './FileFAB.svelte';
  import FileMoveDialog from './FileMoveDialog.svelte';
  import FilePreviewDialog from './FilePreviewDialog.svelte';
  import FilePromptDialog from './FilePromptDialog.svelte';
  import FilePropertiesDialog from './FilePropertiesDialog.svelte';
  import { ApiError, api } from '../lib/api.ts';
  import { canAnyFolder, canFolder } from '../lib/capabilities.ts';
  import {
    FILES_PAGE_SIZE,
    INTERNAL_DRAG_TYPE,
    anyFolderAction,
    appendUniqueEntries,
    baseName,
    chunkKeys,
    crumbTrail,
    deleteTargetsByKind,
    entryDateLabel,
    entryIcon,
    entrySizeLabel,
    entryTypeLabel,
    joinDir,
    markerKey,
    normalizeDirPath,
    normalizeKeyPath,
    parentDir,
    planSelectedMoves,
    pruneSelection,
    reverseMoveEntries,
    selectAll,
    selectRange,
    selectedEntries,
    toggleSelected,
    validateEntryName,
    validateTargetDirInput,
    visibleEntries,
  } from '../lib/files-state.ts';
  import type { MovePlan, SortDir, SortKey } from '../lib/files-state.ts';
  import { errorMessage } from '../lib/format.ts';
  import { isAnyModalOpen } from '../lib/modal-state.svelte.ts';
  import { fileRoutePath } from '../lib/router.ts';
  import { navigate } from '../lib/router.svelte.ts';
  import { sessionStore } from '../lib/session.svelte.ts';
  import { toast, toastError } from '../lib/toast.svelte.ts';
  import type { FileEntry, FileMoveEntry, RolePermissions } from '../../types.ts';

  let {
    params = {},
  }: {
    params?: Record<string, string>;
    query?: Record<string, string>;
  } = $props();

  const EMPTY_PERMS: RolePermissions = { tables: {}, folders: {} };

  const session = $derived(sessionStore.session);
  const perms = $derived(session !== null ? session.permissions : EMPTY_PERMS);
  const allowed = $derived(canAnyFolder(perms, 'read'));

  // ---- Listing / route state -------------------------------------------------

  let dir = $state('');
  let entries = $state.raw<FileEntry[]>([]);
  let cursor = $state<string | null>(null);
  let loading = $state(true);
  let loadingMore = $state(false);
  let refreshing = $state(false);
  let error = $state<string | null>(null);
  let errorKind = $state<'forbidden' | 'notfound' | 'other' | null>(null);

  let showHidden = $state(false);
  let sortKey = $state<SortKey>('name');
  let sortDir = $state<SortDir>('asc');
  let viewMode = $state<'grid' | 'list'>('grid');

  let history = $state<string[]>(['']);
  let historyIndex = $state(0);
  let routeReloadTick = $state(0);
  let listSeq = 0;

  // ---- Selection / rename / FAB / drag state ---------------------------------

  let selected = $state<string[]>([]);
  let anchor = $state<string | null>(null);
  let longSelect = $state(false);
  let suppressClick = false;
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let pressAt = { x: 0, y: 0 };

  let renamingKey = $state<string | null>(null);
  let renameDraft = $state('');
  let renameInput: HTMLInputElement | null | undefined = $state(undefined);

  let fabOpen = $state(false);

  let dragging = $state<string[]>([]);
  let dragTargetEntry = $state<string | null>(null);
  let dragOverCrumb = $state<string | null>(null);
  let uploadDrag = $state(false);
  let fileInput: HTMLInputElement | undefined = $state(undefined);

  let opBusy = $state(false);

  // ---- Undo (in-memory, not persisted) ---------------------------------------

  type UndoEntry = { label: string; run: () => Promise<void> };
  let undoStack = $state.raw<UndoEntry[]>([]);
  let undoBusy = $state(false);

  // ---- Dialog state ----------------------------------------------------------

  type PromptMode = 'newfile' | 'newfolder';
  let promptState = $state.raw<{ mode: PromptMode } | null>(null);
  let moveDialogOpen = $state(false);
  let moveTargets = $state.raw<FileEntry[]>([]);
  let propsEntry = $state.raw<FileEntry | null>(null);
  let previewEntry = $state.raw<FileEntry | null>(null);
  let deleteTargets = $state.raw<FileEntry[] | null>(null);
  let deleteBusy = $state(false);

  type OverwritePrompt = {
    title: string;
    message: string;
    confirmLabel: string;
    danger: boolean;
    resolve: (ok: boolean) => void;
  };
  let overwritePrompt = $state.raw<OverwritePrompt | null>(null);

  // ---- Uploads ---------------------------------------------------------------

  type UploadStatus = 'queued' | 'uploading' | 'done' | 'error' | 'skipped';
  type UploadItem = {
    id: number;
    name: string;
    target: string;
    status: UploadStatus;
    message: string;
  };
  let uploadSeq = 0;
  let uploads = $state.raw<UploadItem[]>([]);
  let uploadBusy = $state(false);
  let uploadsVisible = $state(false);

  // ---- Derived ---------------------------------------------------------------

  const visible = $derived(visibleEntries(entries, { sortKey, sortDir, showHidden }));
  const crumbs = $derived(crumbTrail(dir));
  const selEntries = $derived(selectedEntries(visible, selected));
  const selectionCount = $derived(selEntries.length);
  const lastUndoLabel = $derived(undoStack.length > 0 ? (undoStack[undoStack.length - 1]?.label ?? '') : '');
  const dirLabel = $derived(dir === '' ? '/' : `/${dir}`);

  // Coarse capability for actions whose concrete target key is not known until
  // the user picks a name or drops files (upload/new file/new folder). The
  // concrete key is still validated against canFolder before execution.
  const hasFolderWrite = $derived(anyFolderAction(perms, 'write'));

  const uploadSummary = $derived.by(() => {
    if (uploads.length === 0) return '';
    const done = uploads.filter((item) => item.status === 'done').length;
    const errors = uploads.filter((item) => item.status === 'error').length;
    const skipped = uploads.filter((item) => item.status === 'skipped').length;
    if (uploadBusy) return `Uploading… ${done}/${uploads.length}`;
    return `${done} uploaded${errors > 0 ? `, ${errors} failed` : ''}${skipped > 0 ? `, ${skipped} skipped` : ''}`;
  });

  const deleteTitle = $derived.by(() => {
    const targets = deleteTargets;
    if (targets === null) return 'Delete';
    if (targets.length > 1) return `Delete ${targets.length} items`;
    return targets[0]?.isFolder === true ? 'Delete folder' : 'Delete file';
  });

  const deleteMessage = $derived.by(() => {
    const targets = deleteTargets;
    if (targets === null || targets.length === 0) return '';
    if (targets.length === 1) {
      const target = targets[0];
      if (target === undefined) return '';
      if (target.isFolder) {
        return `Delete folder “${target.name}” and its contents?`;
      }
      return `Delete file “${target.name}”?`;
    }
    const hasFolder = targets.some((item) => item.isFolder);
    return `Delete ${targets.length} selected items?${hasFolder ? ' Folders and their contents will be deleted.' : ''}`;
  });

  const promptTitle = $derived(promptState?.mode === 'newfolder' ? 'New folder' : 'New file');
  const promptConfirmLabel = $derived(
    promptState?.mode === 'newfolder' ? 'Create folder' : 'Create file',
  );
  const moveDialogSummary = $derived.by(() => {
    if (moveTargets.length === 0) return '';
    if (moveTargets.length === 1) {
      const target = moveTargets[0];
      return `Move “${target?.name ?? ''}”`;
    }
    return `Move ${moveTargets.length} items`;
  });

  const moveSuggestions = $derived.by(() => {
    const trail = crumbTrail(dir);
    return trail
      .filter((crumb) => crumb.path !== dir)
      .map((crumb) => ({ label: crumb.label, path: crumb.path }));
  });

  // ---- Permission helpers ----------------------------------------------------

  function canReadKey(key: string): boolean {
    return canFolder(perms, key, 'read');
  }

  function canDeleteEntry(entry: FileEntry): boolean {
    return canFolder(perms, entry.key, 'delete');
  }

  function canMoveSource(entry: FileEntry): boolean {
    return canFolder(perms, entry.key, 'read') && canFolder(perms, entry.key, 'delete');
  }

  function canRenameEntry(entry: FileEntry): boolean {
    // Source permission only. Destination write is validated for the computed
    // target key when the rename is submitted/executed.
    return (
      canFolder(perms, entry.key, 'read') && canFolder(perms, entry.key, 'delete')
    );
  }

  // ---- Navigation ------------------------------------------------------------

  function syncHistory(target: string): void {
    const current = history[historyIndex] ?? '';
    if (current === target) return;
    if (historyIndex > 0 && history[historyIndex - 1] === target) {
      historyIndex -= 1;
      return;
    }
    if (historyIndex < history.length - 1 && history[historyIndex + 1] === target) {
      historyIndex += 1;
      return;
    }
    history = [...history.slice(0, historyIndex + 1), target];
    historyIndex = history.length - 1;
  }

  function errorKindOf(err: unknown): 'forbidden' | 'notfound' | 'other' {
    if (err instanceof ApiError) {
      if (err.status === 403) return 'forbidden';
      if (err.status === 404) return 'notfound';
    }
    return 'other';
  }

  function loadErrorText(err: unknown): string {
    if (err instanceof ApiError) {
      if (err.status === 403) return 'Permission denied.';
      if (err.status === 404) return 'Folder not found.';
    }
    return errorMessage(err);
  }

  function clearSelectionState(): void {
    selected = [];
    anchor = null;
    longSelect = false;
    suppressClick = false;
    fabOpen = false;
  }

  function cancelRename(): void {
    renamingKey = null;
    renameDraft = '';
  }

  function clearSelection(): void {
    clearSelectionState();
    cancelRename();
  }

  function pruneSelectionToVisible(): void {
    const ids = visibleEntries(entries, { sortKey, sortDir, showHidden }).map((entry) => entry.key);
    const next = pruneSelection(selected, ids);
    if (next.length !== selected.length) selected = next;
    if (anchor !== null && !ids.includes(anchor)) anchor = null;
    if (selected.length === 0) longSelect = false;
  }

  function closeOverlays(): void {
    promptState = null;
    moveDialogOpen = false;
    moveTargets = [];
    propsEntry = null;
    previewEntry = null;
    deleteTargets = null;
    fabOpen = false;
    cancelRename();
  }

  type FileScanResult = {
    found: FileEntry | null;
    entries: FileEntry[];
    cursor: string | null;
  };

  const MAX_SCAN_PAGES = 500;

  /**
   * Page through a directory listing until `fileKey` is found or the listing
   * ends. Returns every entry collected so far (so the explorer can show the
   * pages already fetched) plus the cursor for continuing pagination.
   */
  async function scanListingForFile(
    parent: string,
    fileKey: string,
    includeHidden: boolean,
  ): Promise<FileScanResult> {
    const collected: FileEntry[] = [];
    const seenCursors = new Set<string>();
    let nextCursor: string | undefined;
    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
      const res = await api.listFiles(parent, {
        includeHidden,
        limit: FILES_PAGE_SIZE,
        cursor: nextCursor,
      });
      collected.push(...res.entries);
      const found = res.entries.find((entry) => !entry.isFolder && entry.key === fileKey);
      if (found !== undefined) {
        return { found, entries: collected, cursor: res.cursor };
      }
      if (res.cursor === null || seenCursors.has(res.cursor)) {
        return { found: null, entries: collected, cursor: null };
      }
      seenCursors.add(res.cursor);
      nextCursor = res.cursor;
    }
    return { found: null, entries: collected, cursor: null };
  }

  async function resolveRoute(raw: string): Promise<void> {
    const seq = ++listSeq;
    loading = true;
    loadingMore = false;
    refreshing = false;
    error = null;
    errorKind = null;
    entries = [];
    cursor = null;
    clearSelectionState();
    cancelRename();
    closeOverlays();

    const clean = normalizeKeyPath(raw);
    const isFileLink = clean !== '' && !clean.endsWith('/');

    if (!isFileLink) {
      const targetDir = normalizeDirPath(clean);
      syncHistory(targetDir);
      dir = targetDir;
      try {
        const res = await api.listFiles(targetDir, {
          includeHidden: showHidden,
          limit: FILES_PAGE_SIZE,
        });
        if (seq !== listSeq) return;
        entries = res.entries;
        cursor = res.cursor;
        error = null;
        errorKind = null;
        loading = false;
        pruneSelectionToVisible();
      } catch (err) {
        if (seq !== listSeq) return;
        errorKind = errorKindOf(err);
        error = loadErrorText(err);
        loading = false;
      }
      return;
    }

    // Direct URL `/files/<path>` without a trailing slash: treat it as a file
    // deep link. Load the parent folder. If a matching file entry exists,
    // select it and open the preview. Otherwise, try listing `<path>/` as a
    // directory (in case a directory URL lacks its trailing slash). If that
    // also fails, show a not-found state with recovery actions.
    const parent = parentDir(clean);
    syncHistory(parent);
    dir = parent;
    let scan: FileScanResult;
    try {
      // Page through the parent listing (not just the first 200 entries) to
      // resolve the deep-linked file.
      scan = await scanListingForFile(parent, clean, showHidden);
      if (seq !== listSeq) return;
      if (scan.found === null && !showHidden && baseName(clean).startsWith('.')) {
        // Dotfiles are omitted from the default listing. Retry with hidden
        // entries included when the link targets a dotfile.
        try {
          const hiddenScan = await scanListingForFile(parent, clean, true);
          if (seq !== listSeq) return;
          if (hiddenScan.found !== null) scan = hiddenScan;
        } catch {
          // Ignore hidden retry failures and fall back to the default listing.
        }
      }
    } catch (err) {
      if (seq !== listSeq) return;
      errorKind = errorKindOf(err);
      error = loadErrorText(err);
      loading = false;
      return;
    }
    entries = scan.entries;
    cursor = scan.cursor;

    const match = scan.found;
    if (match !== null) {
      selected = [match.key];
      anchor = match.key;
      loading = false;
      previewEntry = match;
      return;
    }

    const dirCandidate = `${clean}/`;
    try {
      const res = await api.listFiles(dirCandidate, {
        includeHidden: showHidden,
        limit: FILES_PAGE_SIZE,
      });
      if (seq !== listSeq) return;
      dir = dirCandidate;
      entries = res.entries;
      cursor = res.cursor;
      error = null;
      errorKind = null;
      loading = false;
      syncHistory(dirCandidate);
      pruneSelectionToVisible();
      return;
    } catch (dirErr) {
      if (seq !== listSeq) return;
      if (dirErr instanceof ApiError && dirErr.status === 403) {
        errorKind = 'forbidden';
        error = 'Permission denied.';
      } else {
        errorKind = 'notfound';
        error = 'Folder not found.';
      }
      entries = [];
      cursor = null;
      loading = false;
    }
  }

  $effect(() => {
    const raw = params.path ?? '';
    const tick = routeReloadTick;
    void tick;
    if (!allowed) return;
    untrack(() => {
      void resolveRoute(raw);
    });
  });

  onDestroy(() => {
    clearPress();
  });

  function go(targetRaw: string): void {
    const target = normalizeDirPath(targetRaw);
    if (renamingKey !== null) cancelRename();
    clearSelectionState();
    promptState = null;
    moveDialogOpen = false;
    moveTargets = [];
    propsEntry = null;
    previewEntry = null;
    deleteTargets = null;
    fabOpen = false;
    if (target === dir) {
      if (errorKind !== null) {
        routeReloadTick += 1;
      } else {
        void refreshListing(true);
      }
      return;
    }
    navigate(fileRoutePath(target));
  }

  function goBack(): void {
    if (historyIndex <= 0) return;
    const target = history[historyIndex - 1];
    if (target === undefined) return;
    closeOverlays();
    clearSelectionState();
    navigate(fileRoutePath(target));
  }

  function goForward(): void {
    if (historyIndex >= history.length - 1) return;
    const target = history[historyIndex + 1];
    if (target === undefined) return;
    closeOverlays();
    clearSelectionState();
    navigate(fileRoutePath(target));
  }

  async function refreshListing(indicator = false): Promise<void> {
    if (errorKind !== null) {
      routeReloadTick += 1;
      return;
    }
    const target = dir;
    const seq = ++listSeq;
    loadingMore = false;
    // Drop any stale pagination state immediately so an in-flight "Load more"
    // cannot append old entries to the refreshed listing.
    cursor = null;
    entries = [];
    if (indicator) refreshing = true;
    try {
      const res = await api.listFiles(target, {
        includeHidden: showHidden,
        limit: FILES_PAGE_SIZE,
      });
      if (seq !== listSeq || dir !== target) return;
      entries = res.entries;
      cursor = res.cursor;
      error = null;
      errorKind = null;
      pruneSelectionToVisible();
    } catch (err) {
      if (seq !== listSeq) return;
      toastError(err);
    } finally {
      if (seq === listSeq) {
        loading = false;
        loadingMore = false;
        refreshing = false;
      }
    }
  }

  function onRefreshClick(): void {
    void refreshListing(true);
  }

  async function loadMore(): Promise<void> {
    const nextCursor = cursor;
    if (
      nextCursor === null ||
      loadingMore ||
      loading ||
      refreshing ||
      errorKind !== null
    ) {
      return;
    }
    const target = dir;
    const seq = ++listSeq;
    const includeHidden = showHidden;
    loadingMore = true;
    try {
      const res = await api.listFiles(target, {
        includeHidden,
        limit: FILES_PAGE_SIZE,
        cursor: nextCursor,
      });
      // Ignore responses from a stale listing generation (refresh/navigation/
      // hidden-toggle racing with this request).
      if (seq !== listSeq || dir !== target) return;
      entries = appendUniqueEntries(entries, res.entries);
      cursor = res.cursor;
    } catch (err) {
      if (seq !== listSeq) return;
      toastError(err);
    } finally {
      if (seq === listSeq) loadingMore = false;
    }
  }

  // ---- Toolbar controls ------------------------------------------------------

  function setSortKey(event: Event): void {
    const value = (event.currentTarget as HTMLSelectElement).value;
    if (value === 'name' || value === 'uploaded' || value === 'size') sortKey = value;
  }

  function toggleSortDir(): void {
    sortDir = sortDir === 'asc' ? 'desc' : 'asc';
  }

  function clickSortHeader(key: SortKey): void {
    if (sortKey === key) {
      sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      sortKey = key;
      sortDir = 'asc';
    }
  }

  function ariaSortFor(key: SortKey): 'ascending' | 'descending' | 'none' {
    if (sortKey !== key) return 'none';
    return sortDir === 'asc' ? 'ascending' : 'descending';
  }

  function onToggleHidden(event: Event): void {
    showHidden = (event.currentTarget as HTMLInputElement).checked;
    clearSelection();
    cursor = null;
    entries = [];
    if (errorKind !== null) {
      routeReloadTick += 1;
    } else {
      void refreshListing(true);
    }
  }

  // ---- Selection -------------------------------------------------------------

  function isSelected(key: string): boolean {
    return selected.includes(key);
  }

  function onEntryClick(entry: FileEntry, event: MouseEvent): void {
    event.stopPropagation();
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (renamingKey === entry.key) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('.rename-input')) return;
    fabOpen = false;

    const ids = visible.map((item) => item.key);
    if (event.shiftKey && anchor !== null && anchor !== entry.key) {
      const additive = event.ctrlKey || event.metaKey;
      selected = selectRange(ids, anchor, entry.key, selected, additive);
      if (!additive) longSelect = false;
      return;
    }
    if (event.ctrlKey || event.metaKey || longSelect) {
      selected = toggleSelected(selected, entry.key);
      anchor = entry.key;
      if (selected.length === 0) longSelect = false;
      return;
    }
    selected = [entry.key];
    anchor = entry.key;
    longSelect = false;
  }

  function onContentClick(event: MouseEvent): void {
    if (renamingKey !== null) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-entry]')) return;
    clearSelectionState();
  }

  function onContainerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && event.target === event.currentTarget) {
      clearSelectionState();
    }
  }

  function clearPress(): void {
    if (pressTimer !== undefined) {
      clearTimeout(pressTimer);
      pressTimer = undefined;
    }
  }

  function onEntryPointerDown(entry: FileEntry, event: PointerEvent): void {
    suppressClick = false;
    if (event.pointerType === 'mouse') return;
    if (renamingKey === entry.key) return;
    clearPress();
    pressAt = { x: event.clientX, y: event.clientY };
    pressTimer = setTimeout(() => {
      pressTimer = undefined;
      longSelect = true;
      suppressClick = true;
      if (!selected.includes(entry.key)) selected = [...selected, entry.key];
      anchor = entry.key;
      fabOpen = false;
      const nav = navigator as Navigator & { vibrate?: (pattern: number | number[]) => boolean };
      if (typeof nav.vibrate === 'function') {
        try {
          nav.vibrate(8);
        } catch {
          // Vibration is best-effort.
        }
      }
    }, 450);
  }

  function onEntryPointerMove(event: PointerEvent): void {
    if (pressTimer === undefined) return;
    if (Math.hypot(event.clientX - pressAt.x, event.clientY - pressAt.y) > 12) clearPress();
  }

  function onEntryKeydown(entry: FileEntry, event: KeyboardEvent): void {
    if (event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      fabOpen = false;
      if (event.ctrlKey || event.metaKey) {
        selected = toggleSelected(selected, entry.key);
        anchor = entry.key;
      } else if (event.shiftKey && anchor !== null) {
        selected = selectRange(visible.map((item) => item.key), anchor, entry.key, selected, false);
        longSelect = false;
      } else {
        selected = [entry.key];
        anchor = entry.key;
        longSelect = false;
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (renamingKey !== null) return;
      selected = [entry.key];
      anchor = entry.key;
      longSelect = false;
      openEntry(entry);
    } else if (event.key === 'F2') {
      event.preventDefault();
      event.stopPropagation();
      startRename(entry);
    }
  }

  // ---- Open / preview --------------------------------------------------------

  function openEntry(entry: FileEntry): void {
    if (renamingKey !== null) return;
    if (entry.isFolder) {
      go(entry.key);
      return;
    }
    if (!canReadKey(entry.key)) {
      toast('Permission denied.', 'error');
      return;
    }
    fabOpen = false;
    previewEntry = entry;
  }

  function onEntryDblClick(entry: FileEntry, event: MouseEvent): void {
    event.stopPropagation();
    if (renamingKey !== null) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-name]') && canRenameEntry(entry)) {
      startRename(entry);
      return;
    }
    // Read-only / no-delete roles fall through to opening the entry so the
    // name text remains a working double-click target.
    openEntry(entry);
  }

  // ---- Inline rename ---------------------------------------------------------

  $effect(() => {
    // Focus the inline rename input as soon as it mounts.
    const key = renamingKey;
    const input = renameInput;
    if (key !== null && input !== undefined && input !== null) {
      queueMicrotask(() => {
        if (renameInput === input && renamingKey === key) {
          input.focus();
          input.select();
        }
      });
    }
  });

  function startRename(entry: FileEntry): void {
    if (!canRenameEntry(entry)) {
      toast('Permission denied.', 'error');
      return;
    }
    selected = [entry.key];
    anchor = entry.key;
    longSelect = false;
    fabOpen = false;
    renameDraft = entry.name;
    renamingKey = entry.key;
  }

  function onRenameKeydown(event: KeyboardEvent): void {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      void commitRenameInline();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelRename();
    }
  }

  async function commitRenameInline(): Promise<void> {
    const key = renamingKey;
    if (key === null) return;
    const entry = entries.find((item) => item.key === key);
    const value = renameDraft.trim();
    renamingKey = null;
    renameDraft = '';
    if (entry === undefined) return;
    if (value === entry.name) return;
    const validation = validateEntryName(value);
    if (validation !== null) {
      toast(validation, 'error');
      return;
    }
    try {
      await renameEntry(entry, value);
    } catch (err) {
      toastError(err);
    }
  }

  // ---- Move / rename execution -----------------------------------------------

  type MoveResult = {
    done: FileMoveEntry[];
    overwritten: boolean;
    merged: boolean;
    skipped: string[];
    failures: string[];
  };

  function askOverwrite(message: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      overwritePrompt = {
        title: 'Overwrite file?',
        message,
        confirmLabel: 'Overwrite',
        danger: true,
        resolve,
      };
    });
  }

  function askMerge(message: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      overwritePrompt = {
        title: 'Merge into existing folder?',
        message,
        confirmLabel: 'Merge',
        danger: false,
        resolve,
      };
    });
  }

  function answerOverwrite(ok: boolean): void {
    const pending = overwritePrompt;
    overwritePrompt = null;
    if (pending !== null) pending.resolve(ok);
  }

  /** True when the parent listing contains a folder entry with this name. */
  async function parentListingHasFolder(parent: string, name: string): Promise<boolean> {
    const seenCursors = new Set<string>();
    let nextCursor: string | undefined;
    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
      const res = await api.listFiles(parent, {
        includeHidden: true,
        limit: FILES_PAGE_SIZE,
        cursor: nextCursor,
      });
      if (res.entries.some((entry) => entry.isFolder && entry.name === name)) return true;
      if (res.cursor === null || seenCursors.has(res.cursor)) return false;
      seenCursors.add(res.cursor);
      nextCursor = res.cursor;
    }
    return false;
  }

  /**
   * Detect whether a destination folder already exists (so folder rename/move
   * must ask before merging contents). Checks the destination listing itself
   * (any entry, including `.keep`, or more pages) and falls back to the parent
   * listing for a folder entry of the same name. Permission/listing errors are
   * treated as "unknown" so the server 409 conflict path handles collisions.
   */
  async function destinationFolderExists(targetDirRaw: string): Promise<boolean> {
    const targetDir = normalizeDirPath(targetDirRaw);
    if (targetDir === '') return false;
    try {
      const res = await api.listFiles(targetDir, { includeHidden: true, limit: 1 });
      if (res.entries.length > 0 || res.cursor !== null) return true;
    } catch {
      // Destination missing or unreadable: fall back to the parent listing.
    }
    const name = baseName(targetDir);
    if (name === '') return false;
    try {
      return await parentListingHasFolder(parentDir(targetDir), name);
    } catch {
      return false;
    }
  }

  function pushUndo(label: string, run: () => Promise<void>): void {
    const entry: UndoEntry = { label, run };
    undoStack = [...undoStack.slice(-49), entry];
  }

  function reportMoveOutcome(label: string, result: MoveResult): void {
    const movedCount = result.done.length;
    const problems: string[] = [];
    if (result.skipped.length > 0) problems.push(`${result.skipped.length} skipped`);
    if (result.failures.length > 0) problems.push(`${result.failures.length} failed`);
    const summary = `moved ${movedCount} item${movedCount === 1 ? '' : 's'}`;
    if (problems.length === 0) {
      if (movedCount > 0) toast(`${label}: ${summary}`, 'success');
      return;
    }
    const details = result.failures.slice(0, 4).join(', ');
    const more = result.failures.length > 4 ? `, +${result.failures.length - 4} more` : '';
    toast(
      `${label}: ${summary}, ${problems.join(', ')}${details !== '' ? `: ${details}${more}` : ''}`,
      'error',
    );
  }

  function failureText(failure: { code: string; message: string }): string {
    return failure.message !== '' ? failure.message : failure.code;
  }

  function isConflictError(err: unknown): boolean {
    return err instanceof ApiError && (err.status === 409 || err.code === 'CONFLICT');
  }

  /**
   * Move every object under `from` (folder prefix ending "/") to `to` via the
   * server folder-move endpoint, following nextCursor pages. A 409 conflict
   * prompts for overwrite confirmation. If confirmed the current cursor page is
   * retried with overwrite: true, and if declined remaining pages are aborted
   * while keeping any pages already moved.
   */
  async function runFolderMove(
    from: string,
    to: string,
    opts: { merged?: boolean } = {},
  ): Promise<MoveResult> {
    const result: MoveResult = {
      done: [],
      overwritten: false,
      merged: opts.merged === true,
      skipped: [],
      failures: [],
    };
    let cursor: string | undefined;
    let overwrite = false;
    const seenCursors = new Set<string>();
    for (;;) {
      try {
        const page = await api.moveFolder(from, to, {
          overwrite,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        result.done.push(...page.moved);
        for (const failure of page.failed) {
          result.failures.push(`${failure.from}: ${failureText(failure)}`);
        }
        if (page.nextCursor === null) break;
        if (seenCursors.has(page.nextCursor)) {
          result.failures.push(`${from}: pagination loop detected`);
          break;
        }
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      } catch (err) {
        if (isConflictError(err) && !overwrite) {
          const detail = errorMessage(err);
          const message =
            detail !== ''
              ? `${detail} Overwrite files?`
              : 'Files already exist. Overwrite them?';
          const ok = await askOverwrite(message);
          if (!ok) {
            result.skipped.push(from);
            break;
          }
          overwrite = true;
          result.overwritten = true;
          continue; // retry the current cursor page with overwrite: true
        }
        if (result.done.length === 0) throw err;
        result.failures.push(`${from}: ${errorMessage(err)}`);
        break;
      }
    }
    return result;
  }

  /** Reverse a folder move for undo, following cursor pages to completion. */
  async function undoFolderMove(from: string, to: string): Promise<void> {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (;;) {
      const page = await api.moveFolder(from, to, {
        overwrite: false,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (page.failed.length > 0) {
        const details = page.failed
          .slice(0, 3)
          .map((failure) => `${failure.from}: ${failureText(failure)}`)
          .join(', ');
        throw new Error(`Could not undo move: ${details}`);
      }
      if (page.nextCursor === null) break;
      if (seenCursors.has(page.nextCursor)) {
        throw new Error('Could not undo move: pagination loop detected');
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  /** Move single file objects via POST /files/move { from, to } (object mode). */
  async function executeObjectMoves(plans: MovePlan[]): Promise<MoveResult> {
    const result: MoveResult = { done: [], overwritten: false, merged: false, skipped: [], failures: [] };
    for (const plan of plans) {
      if (plan.isFolder) continue;
      if (
        !canFolder(perms, plan.from, 'read') ||
        !canFolder(perms, plan.from, 'delete') ||
        !canFolder(perms, plan.to, 'write')
      ) {
        result.failures.push(`${plan.from}: Permission denied.`);
        continue;
      }
      try {
        await api.moveFile(plan.from, plan.to, false);
        result.done.push({ from: plan.from, to: plan.to });
      } catch (err) {
        if (isConflictError(err)) {
          const ok = await askOverwrite(`Overwrite “${plan.to}”?`);
          if (!ok) {
            result.skipped.push(plan.from);
            continue;
          }
          try {
            await api.moveFile(plan.from, plan.to, true);
            result.done.push({ from: plan.from, to: plan.to });
            result.overwritten = true;
          } catch (retryErr) {
            result.failures.push(`${plan.from}: ${errorMessage(retryErr)}`);
          }
        } else {
          result.failures.push(`${plan.from}: ${errorMessage(err)}`);
        }
      }
    }
    return result;
  }

  async function renameEntry(entry: FileEntry, newName: string): Promise<void> {
    const validation = validateEntryName(newName);
    if (validation !== null) throw new Error(validation);
    if (newName === entry.name) return;
    if (!canRenameEntry(entry)) {
      throw new Error('Permission denied.');
    }
    const newKey = entry.isFolder
      ? `${joinDir(dir, newName)}/`
      : joinDir(dir, newName);
    if (newKey === entry.key) return;
    if (!canFolder(perms, newKey, 'write')) {
      throw new Error('Permission denied.');
    }

    if (entry.isFolder) {
      let merging = false;
      if (await destinationFolderExists(newKey)) {
        const ok = await askMerge(
          `“/${newKey}” already exists.`,
        );
        if (!ok) {
          toast('Rename cancelled: folder already exists.', 'info');
          return;
        }
        merging = true;
      }
      const result = await runFolderMove(entry.key, newKey, { merged: merging });
      if (
        result.done.length === 0 &&
        result.failures.length === 0 &&
        result.skipped.length === 0
      ) {
        throw new Error('Folder is empty.');
      }
      await refreshListing();
      if (result.done.length > 0 && !result.overwritten && !result.merged) {
        pushUndo(`rename “${entry.name}”`, async () => {
          await undoFolderMove(newKey, entry.key);
        });
      }
      const stillThere = visible.some((item) => item.key === newKey);
      if (stillThere) {
        selected = [newKey];
        anchor = newKey;
        longSelect = false;
      }
      if (result.failures.length === 0 && result.skipped.length === 0) {
        toast(`Renamed “${entry.name}” to “${newName}”`, 'success');
      } else {
        reportMoveOutcome(`Rename “${entry.name}”`, result);
      }
      return;
    }

    let overwritten = false;
    try {
      await api.moveFile(entry.key, newKey, false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const ok = await askOverwrite(`Overwrite “${newKey}”?`);
        if (!ok) return;
        await api.moveFile(entry.key, newKey, true);
        overwritten = true;
      } else {
        throw err;
      }
    }
    await refreshListing();
    if (!overwritten) {
      // Overwrites are intentionally not undoable (the replaced file is gone).
      pushUndo(`rename “${entry.name}”`, async () => {
        await api.moveFile(newKey, entry.key);
      });
    }
    if (visible.some((item) => item.key === newKey)) {
      selected = [newKey];
      anchor = newKey;
      longSelect = false;
    }
    toast(`Renamed “${entry.name}” to “${newName}”`, 'success');
  }

  async function moveSourcesToDir(sources: string[], targetDirRaw: string): Promise<void> {
    const targetDir = normalizeDirPath(targetDirRaw);
    const sourceSet = new Set(sources);
    const moving = entries.filter((entry) => sourceSet.has(entry.key));
    if (moving.length === 0) return;
    // Permission (source read+delete, destination concrete key write) is
    // checked per move plan at execution and surfaced via reportMoveOutcome.
    await moveEntries(moving, targetDir);
  }

  async function moveEntries(entriesToMove: FileEntry[], targetDirRaw: string): Promise<void> {
    if (opBusy) {
      toast('Another operation is in progress.', 'info');
      return;
    }
    const targetDir = normalizeDirPath(targetDirRaw);
    const plans = planSelectedMoves(entriesToMove, targetDir);
    if (plans.length === 0) {
      toast('Nothing to move.', 'info');
      return;
    }
    opBusy = true;
    fabOpen = false;
    try {
      const result: MoveResult = {
        done: [],
        overwritten: false,
        merged: false,
        skipped: [],
        failures: [],
      };
      const folderUndos: { from: string; to: string }[] = [];
      const objectMoves: FileMoveEntry[] = [];
      for (const plan of plans) {
        const source = entriesToMove.find((entry) =>
          entry.isFolder ? normalizeDirPath(entry.key) === plan.from : entry.key === plan.from,
        );
        if (source === undefined) continue;
        if (source.isFolder) {
          if (!canMoveSource(source)) {
            result.failures.push(`${source.key}: Permission denied.`);
            continue;
          }
          // Merging into an existing destination folder requires explicit
          // confirmation and is never undoable.
          let merging = false;
          if (await destinationFolderExists(plan.to)) {
            const ok = await askMerge(
              `“/${plan.to}” already exists.`,
            );
            if (!ok) {
              result.skipped.push(plan.from);
              continue;
            }
            merging = true;
            result.merged = true;
          }
          let sub: MoveResult;
          try {
            sub = await runFolderMove(plan.from, plan.to, { merged: merging });
          } catch (err) {
            result.failures.push(`${source.key}: ${errorMessage(err)}`);
            continue;
          }
          result.done.push(...sub.done);
          result.overwritten = result.overwritten || sub.overwritten;
          result.merged = result.merged || sub.merged;
          result.skipped.push(...sub.skipped);
          result.failures.push(...sub.failures);
          if (sub.done.length > 0 && !sub.overwritten && !sub.merged) {
            folderUndos.push({ from: plan.to, to: plan.from });
          }
        } else {
          const sub = await executeObjectMoves([plan]);
          result.done.push(...sub.done);
          result.overwritten = result.overwritten || sub.overwritten;
          result.merged = result.merged || sub.merged;
          result.skipped.push(...sub.skipped);
          result.failures.push(...sub.failures);
          for (const move of sub.done) objectMoves.push(move);
        }
      }
      await refreshListing();
      if (targetDir === dir && result.done.length > 0) {
        const destKeys = new Set(result.done.map((move) => move.to));
        for (const plan of plans) {
          if (plan.isFolder && result.done.some((move) => move.to.startsWith(plan.to))) {
            destKeys.add(plan.to);
          }
        }
        const visibleKeys = new Set(visible.map((item) => item.key));
        const next = [...destKeys].filter((key) => visibleKeys.has(key));
        if (next.length > 0) {
          selected = next;
          anchor = next[next.length - 1] ?? null;
          longSelect = false;
        } else {
          clearSelectionState();
        }
      } else {
        clearSelectionState();
      }
      if (result.done.length > 0 && !result.overwritten && !result.merged) {
        const reverseObjects = reverseMoveEntries(objectMoves);
        const reverseFolders = [...folderUndos].reverse();
        const count = result.done.length;
        pushUndo(`move of ${count} item${count === 1 ? '' : 's'}`, async () => {
          for (const move of reverseObjects) await api.moveFile(move.from, move.to);
          for (const folder of reverseFolders) await undoFolderMove(folder.from, folder.to);
        });
      }
      reportMoveOutcome('Move', result);
    } finally {
      opBusy = false;
    }
  }

  function openMoveDialog(): void {
    if (selEntries.length === 0) return;
    if (!selEntries.every(canMoveSource)) {
      toast('Permission denied.', 'error');
      return;
    }
    fabOpen = false;
    moveTargets = [...selEntries];
    moveDialogOpen = true;
  }

  function moveDestinationError(plans: MovePlan[]): string | null {
    for (const plan of plans) {
      if (!canFolder(perms, plan.to, 'write')) {
        return 'Permission denied.';
      }
    }
    return null;
  }

  function validateMoveInput(raw: string): string | null {
    const check = validateTargetDirInput(raw);
    if (check.error !== null) return check.error;
    const plans = planSelectedMoves(moveTargets, check.dir);
    if (plans.length === 0) {
      return 'Nothing to move.';
    }
    return moveDestinationError(plans);
  }

  async function submitMove(raw: string): Promise<void> {
    const check = validateTargetDirInput(raw);
    if (check.error !== null) throw new Error(check.error);
    const targets = moveTargets;
    const plans = planSelectedMoves(targets, check.dir);
    if (plans.length === 0) {
      throw new Error('Nothing to move.');
    }
    const destError = moveDestinationError(plans);
    if (destError !== null) throw new Error(destError);
    await moveEntries(targets, check.dir);
    moveDialogOpen = false;
    moveTargets = [];
  }

  // ---- Delete ----------------------------------------------------------------

  function requestDelete(targets: FileEntry[] = selEntries): void {
    if (targets.length === 0) return;
    if (!targets.every(canDeleteEntry)) {
      toast('Permission denied.', 'error');
      return;
    }
    fabOpen = false;
    cancelRename();
    deleteBusy = false;
    deleteTargets = [...targets];
  }

  function closeDelete(): void {
    if (deleteBusy) return;
    deleteTargets = null;
  }

  async function confirmDelete(): Promise<void> {
    const targets = deleteTargets;
    if (targets === null || deleteBusy) return;
    deleteBusy = true;
    const { fileKeys, folderPrefixes } = deleteTargetsByKind(targets);
    const failures: string[] = [];
    let deletedCount = 0;
    try {
      // Selected files: one request per batch (max 1000 keys per request).
      for (const batch of chunkKeys(fileKeys)) {
        try {
          const res = await api.deleteKeys(batch);
          deletedCount += res.deleted.length;
          for (const failure of res.failed) {
            failures.push(`${failure.key}: ${failureText(failure)}`);
          }
        } catch (err) {
          const label = batch.length === 1 ? (batch[0] ?? 'file') : `${batch.length} files`;
          failures.push(`${label}: ${errorMessage(err)}`);
        }
      }
      // Each selected folder: paginated server-side prefix delete.
      for (const prefix of folderPrefixes) {
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        try {
          for (;;) {
            const res = await api.deletePrefix(
              prefix,
              cursor !== undefined ? { cursor } : {},
            );
            deletedCount += res.deleted.length;
            for (const failure of res.failed) {
              failures.push(`${failure.key}: ${failureText(failure)}`);
            }
            if (res.nextCursor === null) break;
            if (seenCursors.has(res.nextCursor)) {
              failures.push(`${prefix}: pagination loop detected`);
              break;
            }
            seenCursors.add(res.nextCursor);
            cursor = res.nextCursor;
          }
        } catch (err) {
          failures.push(`${prefix}: ${errorMessage(err)}`);
        }
      }
    } finally {
      deleteBusy = false;
      deleteTargets = null;
    }
    clearSelectionState();
    await refreshListing();
    const itemsLabel =
      targets.length === 1 ? `“${targets[0]?.name ?? ''}”` : `${targets.length} items`;
    if (failures.length > 0) {
      const details = failures.slice(0, 4).join(', ');
      const more = failures.length > 4 ? `, +${failures.length - 4} more` : '';
      toast(
        `Delete of ${itemsLabel} finished with ${failures.length} error${failures.length === 1 ? '' : 's'}: ${details}${more}`,
        'error',
      );
    } else {
      const filesNote =
        deletedCount > 0
          ? ` (${deletedCount} file${deletedCount === 1 ? '' : 's'})`
          : '';
      toast(`Deleted ${itemsLabel}${filesNote}`, 'success');
    }
  }

  // ---- Download --------------------------------------------------------------

  function triggerDownload(blob: Blob, name: string): void {
    const objectHref = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectHref;
    anchor.download = name;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectHref), 1000);
  }

  async function downloadSelected(): Promise<void> {
    const filesToDownload = selEntries.filter((entry) => !entry.isFolder);
    if (filesToDownload.length === 0) {
      toast('No files selected.', 'info');
      return;
    }
    fabOpen = false;
    const failures: string[] = [];
    let count = 0;
    for (const entry of filesToDownload) {
      if (!canReadKey(entry.key)) {
        failures.push(`${entry.name}: Permission denied.`);
        continue;
      }
      try {
        const res = await api.downloadFile(entry.key);
        const blob = await res.blob();
        triggerDownload(blob, entry.name);
        count += 1;
      } catch (err) {
        failures.push(`${entry.name}: ${errorMessage(err)}`);
      }
    }
    if (failures.length > 0) {
      toast(
        `Downloaded ${count} file${count === 1 ? '' : 's'}. Failed: ${failures.slice(0, 3).join(', ')}${failures.length > 3 ? '…' : ''}`,
        'error',
      );
    } else if (count > 0) {
      toast(`Downloaded ${count} file${count === 1 ? '' : 's'}`, 'success');
    }
  }

  // ---- New file / folder -----------------------------------------------------

  function openPrompt(mode: PromptMode): void {
    fabOpen = false;
    promptState = { mode };
  }

  async function submitPrompt(name: string): Promise<void> {
    const state = promptState;
    if (state === null) return;
    const validation = validateEntryName(name);
    if (validation !== null) throw new Error(validation);
    if (entries.some((entry) => entry.name === name)) {
      throw new Error(`“${name}” already exists.`);
    }
    if (state.mode === 'newfolder') {
      const marker = markerKey(dir, name);
      if (!canFolder(perms, marker, 'write')) {
        throw new Error('Permission denied.');
      }
      try {
        await api.uploadFile(marker, new Blob([''], { type: 'application/octet-stream' }), {
          ifNoneMatch: true,
          contentType: 'application/octet-stream',
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 412) {
          throw new Error(`“${name}” already exists.`);
        }
        throw err;
      }
      pushUndo(`new folder “${name}”`, async () => {
        await api.deleteFile(marker);
      });
      promptState = null;
      await refreshListing();
      const folderKey = `${joinDir(dir, name)}/`;
      if (visible.some((entry) => entry.key === folderKey)) {
        selected = [folderKey];
        anchor = folderKey;
        longSelect = false;
      }
      toast(`Created folder “${name}”`, 'success');
    } else {
      const target = joinDir(dir, name);
      if (!canFolder(perms, target, 'write')) {
        throw new Error('Permission denied.');
      }
      try {
        await api.uploadFile(target, new Blob([''], { type: 'text/plain' }), {
          ifNoneMatch: true,
          contentType: 'text/plain',
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 412) {
          throw new Error(`“${name}” already exists.`);
        }
        throw err;
      }
      pushUndo(`new file “${name}”`, async () => {
        await api.deleteFile(target);
      });
      promptState = null;
      await refreshListing();
      if (visible.some((entry) => entry.key === target)) {
        selected = [target];
        anchor = target;
        longSelect = false;
      }
      toast(`Created file “${name}”`, 'success');
    }
  }

  // ---- Properties ------------------------------------------------------------

  function openProperties(entry: FileEntry): void {
    if (!canReadKey(entry.key)) {
      toast('Permission denied.', 'error');
      return;
    }
    fabOpen = false;
    propsEntry = entry;
  }

  // ---- Uploads ---------------------------------------------------------------

  function updateUpload(id: number, patch: Partial<UploadItem>): void {
    uploads = uploads.map((item) => (item.id === id ? { ...item, ...patch } : item));
  }

  function triggerUpload(): void {
    if (!hasFolderWrite) {
      toast('Permission denied.', 'error');
      return;
    }
    fabOpen = false;
    fileInput?.click();
  }

  async function onFileInputChange(): Promise<void> {
    const input = fileInput;
    if (input === undefined || input === null) return;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) await uploadFiles(files);
  }

  function dismissUploads(): void {
    if (uploadBusy) return;
    uploadsVisible = false;
    uploads = [];
  }

  async function uploadFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    if (uploadBusy) {
      toast('An upload is already in progress.', 'info');
      return;
    }
    if (!hasFolderWrite) {
      toast('Permission denied.', 'error');
      return;
    }
    const destDir = dir;
    const batch: UploadItem[] = files.map((file) => ({
      id: ++uploadSeq,
      name: file.name,
      target: joinDir(destDir, file.name),
      status: 'queued',
      message: '',
    }));
    uploads = batch;
    uploadsVisible = true;
    uploadBusy = true;
    fabOpen = false;
    const createdKeys: string[] = [];
    const failures: string[] = [];
    let uploadedCount = 0;
    let skippedCount = 0;
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const item = batch[i];
        if (file === undefined || item === undefined) continue;
        const target = item.target;
        if (!canFolder(perms, target, 'write')) {
          const message = 'Permission denied.';
          updateUpload(item.id, { status: 'error', message });
          failures.push(`${item.name}: ${message}`);
          continue;
        }
        updateUpload(item.id, { status: 'uploading', message: '' });
        let overwritten = false;
        try {
          await api.uploadFile(target, file, {
            ifNoneMatch: true,
            contentType: file.type || undefined,
          });
        } catch (err) {
          if (err instanceof ApiError && err.status === 412) {
            const ok = await askOverwrite(`Overwrite “${target}”?`);
            if (!ok) {
              updateUpload(item.id, { status: 'skipped', message: 'Skipped' });
              skippedCount += 1;
              continue;
            }
            let etag: string | undefined;
            const existing = entries.find((entry) => !entry.isFolder && entry.key === target);
            if (existing?.etag !== undefined && existing.etag !== '') {
              etag = existing.etag;
            } else {
              try {
                const head = await api.headFile(target);
                if (head?.etag !== undefined && head.etag !== '') etag = head.etag;
              } catch {
                etag = undefined;
              }
            }
            try {
              if (etag !== undefined) {
                await api.uploadFile(target, file, {
                  ifMatch: etag,
                  contentType: file.type || undefined,
                });
              } else {
                // No etag available: plain retry after explicit confirmation.
                await api.uploadFile(target, file, { contentType: file.type || undefined });
              }
              overwritten = true;
            } catch (retryErr) {
              const message =
                retryErr instanceof ApiError && retryErr.status === 412
                  ? 'File changed on the server. Try again.'
                  : errorMessage(retryErr);
              updateUpload(item.id, { status: 'error', message });
              failures.push(`${item.name}: ${message}`);
              continue;
            }
          } else {
            const message = errorMessage(err);
            updateUpload(item.id, { status: 'error', message });
            failures.push(`${item.name}: ${message}`);
            continue;
          }
        }
        updateUpload(item.id, {
          status: 'done',
          message: overwritten ? 'Overwritten' : 'Uploaded',
        });
        uploadedCount += 1;
        if (!overwritten) createdKeys.push(target);
      }
    } finally {
      uploadBusy = false;
      if (fileInput !== undefined && fileInput !== null) fileInput.value = '';
    }
    if (createdKeys.length > 0) {
      pushUndo(`upload of ${createdKeys.length} file${createdKeys.length === 1 ? '' : 's'}`, async () => {
        for (const key of createdKeys) await api.deleteFile(key);
      });
    }
    if (uploadedCount > 0) {
      await refreshListing();
    }
    const skippedNote = skippedCount > 0 ? `, ${skippedCount} skipped` : '';
    if (failures.length > 0) {
      toast(
        `Uploaded ${uploadedCount} of ${files.length} file${files.length === 1 ? '' : 's'}${skippedNote}. ${failures.length} failed: ${failures.slice(0, 3).join(', ')}${failures.length > 3 ? '…' : ''}`,
        'error',
      );
    } else if (uploadedCount > 0 || skippedCount > 0) {
      toast(
        `Uploaded ${uploadedCount} file${uploadedCount === 1 ? '' : 's'}${skippedNote}`,
        uploadedCount > 0 ? 'success' : 'info',
      );
    }
  }

  // ---- Undo ------------------------------------------------------------------

  async function undoLast(): Promise<void> {
    if (undoBusy || undoStack.length === 0) return;
    const entry = undoStack[undoStack.length - 1];
    if (entry === undefined) return;
    undoBusy = true;
    fabOpen = false;
    try {
      await entry.run();
      // Pop only after success: a partial/multi-page undo failure keeps the entry
      // so retrying undo can finish the remaining objects.
      undoStack = undoStack.slice(0, -1);
      await refreshListing();
      toast(`Undid ${entry.label}`, 'success');
    } catch (err) {
      toastError(err);
      await refreshListing();
    } finally {
      undoBusy = false;
    }
  }

  // ---- Drag & drop -----------------------------------------------------------

  function hasExternalFiles(event: DragEvent): boolean {
    const types = event.dataTransfer?.types;
    if (types === undefined || types === null) return false;
    const list = Array.from(types);
    return list.includes('Files') && !list.includes(INTERNAL_DRAG_TYPE);
  }

  function draggedKeys(event: DragEvent | null): string[] {
    if (dragging.length > 0) return [...dragging];
    const raw =
      event?.dataTransfer?.getData(INTERNAL_DRAG_TYPE) ||
      event?.dataTransfer?.getData('text/plain') ||
      '';
    if (raw === '') return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string');
      }
    } catch {
      // Fall through to newline-separated parsing.
    }
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  }

  function canDropIntoDir(targetDirRaw: string): boolean {
    if (dragging.length === 0) return false;
    const targetDir = normalizeDirPath(targetDirRaw);
    // Permission is validated against the concrete destination key at move
    // execution (and reported as an error toast).
    return dragging.some((key) => {
      if (dragging.includes(targetDir)) return false;
      const isFolderKey = key.endsWith('/');
      if (isFolderKey && (targetDir === key || targetDir.startsWith(key))) return false;
      return parentDir(key) !== targetDir;
    });
  }

  function onEntryDragStart(entry: FileEntry, event: DragEvent): void {
    if (renamingKey !== null) {
      event.preventDefault();
      return;
    }
    if (!selected.includes(entry.key)) {
      selected = [entry.key];
      anchor = entry.key;
      longSelect = false;
    }
    const sources = selectedEntries(visible, selected).map((item) => item.key);
    if (sources.length === 0) {
      event.preventDefault();
      return;
    }
    if (event.dataTransfer !== null) {
      event.dataTransfer.setData(INTERNAL_DRAG_TYPE, JSON.stringify(sources));
      event.dataTransfer.setData('text/plain', sources.join('\n'));
      event.dataTransfer.effectAllowed = 'move';
    }
    dragging = sources;
    dragTargetEntry = null;
    dragOverCrumb = null;
    fabOpen = false;
  }

  function onEntryDragEnd(): void {
    dragging = [];
    dragTargetEntry = null;
    dragOverCrumb = null;
  }

  function onFolderDragOver(entry: FileEntry, event: DragEvent): void {
    if (!entry.isFolder) return;
    if (!canDropIntoDir(entry.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move';
    dragOverCrumb = null;
    dragTargetEntry = entry.key;
  }

  function onFolderDragLeave(entry: FileEntry, event: DragEvent): void {
    if (dragTargetEntry !== entry.key) return;
    const next = event.relatedTarget as Node | null;
    if (next !== null && (event.currentTarget as HTMLElement).contains(next)) return;
    dragTargetEntry = null;
  }

  function onFolderDrop(entry: FileEntry, event: DragEvent): void {
    if (!entry.isFolder) return;
    const sources = draggedKeys(event);
    if (sources.length === 0) return; // External file drops bubble to the explorer upload handler.
    event.preventDefault();
    event.stopPropagation();
    const target = entry.key;
    onEntryDragEnd();
    void moveSourcesToDir(sources, target);
  }

  function onCrumbDragOver(crumbPath: string, event: DragEvent): void {
    if (!canDropIntoDir(crumbPath)) return;
    event.preventDefault();
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move';
    dragTargetEntry = null;
    dragOverCrumb = crumbPath;
  }

  function onCrumbDragLeave(crumbPath: string, event: DragEvent): void {
    if (dragOverCrumb !== crumbPath) return;
    const next = event.relatedTarget as Node | null;
    if (next !== null && (event.currentTarget as HTMLElement).contains(next)) return;
    dragOverCrumb = null;
  }

  function onCrumbDrop(crumbPath: string, event: DragEvent): void {
    const sources = draggedKeys(event);
    if (sources.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    onEntryDragEnd();
    void moveSourcesToDir(sources, crumbPath);
  }

  function onExplorerDragOver(event: DragEvent): void {
    if (!hasExternalFiles(event)) return;
    if (!hasFolderWrite) return;
    event.preventDefault();
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy';
    uploadDrag = true;
  }

  function onExplorerDragLeave(event: DragEvent): void {
    if (!uploadDrag) return;
    const next = event.relatedTarget as Node | null;
    const current = event.currentTarget as HTMLElement;
    if (next !== null && current.contains(next)) return;
    uploadDrag = false;
  }

  function onExplorerDrop(event: DragEvent): void {
    if (!hasExternalFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    uploadDrag = false;
    if (!hasFolderWrite) {
      toast('Permission denied.', 'error');
      return;
    }
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) void uploadFiles(files);
  }

  // ---- FAB items -------------------------------------------------------------

  type FabItem = {
    id: string;
    label: string;
    icon: string;
    danger?: boolean;
    onselect: () => void;
  };

  const fabItems = $derived.by((): FabItem[] => {
    const items: FabItem[] = [];
    if (selEntries.length === 0) {
      if (hasFolderWrite) {
        items.push({
          id: 'upload',
          label: 'Upload files',
          icon: 'upload',
          onselect: () => triggerUpload(),
        });
        items.push({
          id: 'newfile',
          label: 'New file',
          icon: 'filePlus',
          onselect: () => openPrompt('newfile'),
        });
        items.push({
          id: 'newfolder',
          label: 'New folder',
          icon: 'folderPlus',
          onselect: () => openPrompt('newfolder'),
        });
      }
      return items;
    }
    if (selEntries.some((entry) => !entry.isFolder && canFolder(perms, entry.key, 'read'))) {
      items.push({
        id: 'download',
        label: 'Download',
        icon: 'download',
        onselect: () => void downloadSelected(),
      });
    }
    if (selEntries.length === 1) {
      const entry = selEntries[0];
      if (entry !== undefined && canRenameEntry(entry)) {
        items.push({
          id: 'rename',
          label: 'Rename',
          icon: 'edit',
          onselect: () => startRename(entry),
        });
      }
    }
    if (selEntries.every(canMoveSource)) {
      items.push({
        id: 'move',
        label: 'Move to…',
        icon: 'move',
        onselect: () => openMoveDialog(),
      });
    }
    if (selEntries.length === 1) {
      const entry = selEntries[0];
      if (entry !== undefined && canReadKey(entry.key)) {
        items.push({
          id: 'properties',
          label: 'Properties',
          icon: 'info',
          onselect: () => openProperties(entry),
        });
      }
    }
    if (selEntries.every(canDeleteEntry)) {
      items.push({
        id: 'delete',
        label: 'Delete',
        icon: 'trash',
        danger: true,
        onselect: () => requestDelete(selEntries),
      });
    }
    return items;
  });

  // ---- Keyboard shortcuts ----------------------------------------------------

  const INTERACTIVE_SELECTOR =
    'input, textarea, select, button, a, summary, ' +
    '[contenteditable]:not([contenteditable="false"]), ' +
    '[role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], ' +
    '[role="menuitemradio"], [role="checkbox"], [role="switch"], [data-no-files-shortcuts]';

  function isInteractiveTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLElement && target.isContentEditable) return true;
    return target.closest(INTERACTIVE_SELECTOR) !== null;
  }

  function onWindowKeydown(event: KeyboardEvent): void {
    if (!allowed) return;
    // Any open dialog (Modal) owns keyboard handling. Never hijack its keys.
    if (isAnyModalOpen()) return;
    // Respect handlers that already consumed this event (e.g. FAB menu items).
    if (event.defaultPrevented) return;
    if (isInteractiveTarget(event.target)) return;
    if (renamingKey !== null) return;
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    ) {
      event.preventDefault();
      if (event.key === 'ArrowLeft') goBack();
      else goForward();
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      selected = selectAll(visible.map((entry) => entry.key));
      anchor = visible[0]?.key ?? null;
      longSelect = false;
      fabOpen = false;
      return;
    }
    if (event.key === 'Escape') {
      if (fabOpen) {
        fabOpen = false;
        return;
      }
      if (renamingKey !== null) {
        cancelRename();
        return;
      }
      if (selected.length > 0) {
        clearSelectionState();
        return;
      }
      if (longSelect) longSelect = false;
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (selEntries.length > 0) {
        event.preventDefault();
        requestDelete(selEntries);
      }
      return;
    }
    if (event.key === 'F2') {
      if (selEntries.length === 1) {
        const entry = selEntries[0];
        if (entry !== undefined) {
          event.preventDefault();
          startRename(entry);
        }
      }
      return;
    }
    if (event.key === 'Enter') {
      if (selEntries.length === 1) {
        const entry = selEntries[0];
        if (entry !== undefined) {
          event.preventDefault();
          openEntry(entry);
        }
      }
      return;
    }
  }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<section class="screen files-screen">
  <header class="screen-header">
    <div>
      <h1>Files</h1>
    </div>
  </header>

  {#if !allowed}
    <EmptyState
      title="No filesystem access"
      description="No folder permissions."
      icon="lock"
    />
  {:else}
    <div
      class="files-explorer"
      class:upload-drag={uploadDrag}
      role="region"
      aria-label="Filesystem explorer"
      ondragover={onExplorerDragOver}
      ondragleave={onExplorerDragLeave}
      ondrop={onExplorerDrop}
    >
      <div class="files-toolbar">
        <div class="toolbar-nav" role="group" aria-label="Navigation">
          <button
            type="button"
            class="btn btn-icon btn-ghost"
            aria-label="Back"
            title="Back (Alt+←)"
            disabled={historyIndex <= 0}
            onclick={goBack}
          >
            <Icon name="arrowLeft" size={17} />
          </button>
          <button
            type="button"
            class="btn btn-icon btn-ghost"
            aria-label="Forward"
            title="Forward (Alt+→)"
            disabled={historyIndex >= history.length - 1}
            onclick={goForward}
          >
            <Icon name="arrowRight" size={17} />
          </button>
          <button
            type="button"
            class="btn btn-icon btn-ghost"
            aria-label="Refresh folder"
            title="Refresh"
            disabled={refreshing || loading}
            onclick={onRefreshClick}
          >
            {#if refreshing}
              <Spinner size={15} label="Refreshing folder" />
            {:else}
              <Icon name="refresh" size={16} />
            {/if}
          </button>
        </div>

        <nav class="crumbs" aria-label="Folder path">
          {#each crumbs as crumb, index (crumb.path)}
            {#if index > 0}
              <span class="crumb-sep" aria-hidden="true"><Icon name="chevronRight" size={13} /></span>
            {/if}
            {#if index === crumbs.length - 1}
              <span class="crumb crumb-current" aria-current="page">{crumb.label}</span>
            {:else}
              <button
                type="button"
                class="crumb"
                class:crumb-drop={dragOverCrumb === crumb.path}
                title={crumb.path === '' ? 'Root' : `/${crumb.path}`}
                onclick={() => go(crumb.path)}
                ondragover={(event) => onCrumbDragOver(crumb.path, event)}
                ondragleave={(event) => onCrumbDragLeave(crumb.path, event)}
                ondrop={(event) => onCrumbDrop(crumb.path, event)}
              >
                {crumb.label}
              </button>
            {/if}
          {/each}
        </nav>

        <div class="toolbar-controls">
          <select class="input sort-select" value={sortKey} onchange={setSortKey} aria-label="Sort by">
            <option value="name">Name</option>
            <option value="uploaded">Uploaded</option>
            <option value="size">Size</option>
          </select>
          <button
            type="button"
            class="btn btn-icon"
            aria-label={sortDir === 'asc' ? 'Sort descending' : 'Sort ascending'}
            title={sortDir === 'asc' ? 'Ascending, click for descending' : 'Descending, click for ascending'}
            onclick={toggleSortDir}
          >
            <Icon name={sortDir === 'asc' ? 'arrowUp' : 'arrowDown'} size={16} />
          </button>
          <label class="hidden-toggle" title="Include hidden files">
            <input type="checkbox" checked={showHidden} onchange={onToggleHidden} />
            <span>Show hidden</span>
          </label>
          <div class="view-toggle" role="group" aria-label="View mode">
            <button
              type="button"
              class="btn btn-icon"
              class:view-active={viewMode === 'grid'}
              aria-label="Grid view"
              aria-pressed={viewMode === 'grid'}
              onclick={() => (viewMode = 'grid')}
            >
              <Icon name="grid" size={16} />
            </button>
            <button
              type="button"
              class="btn btn-icon"
              class:view-active={viewMode === 'list'}
              aria-label="List view"
              aria-pressed={viewMode === 'list'}
              onclick={() => (viewMode = 'list')}
            >
              <Icon name="list" size={16} />
            </button>
          </div>
        </div>
      </div>

      {#if selEntries.length > 0 || undoStack.length > 0}
        <div class="selection-bar">
          {#if selEntries.length > 0}
            <span class="selection-count">{selEntries.length} selected</span>
            <button type="button" class="btn btn-ghost btn-sm" onclick={clearSelection}>
              Clear selection
            </button>
          {/if}
          <div class="selection-bar-spacer"></div>
          {#if undoStack.length > 0}
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              onclick={() => void undoLast()}
              disabled={undoBusy}
              title={`Undo ${lastUndoLabel}`}
            >
              {#if undoBusy}
                <Spinner size={13} label="Undoing" />
              {:else}
                <Icon name="undo" size={14} />
              {/if}
              Undo {lastUndoLabel}
            </button>
          {/if}
        </div>
      {/if}

      {#if error !== null}
        <div class="files-error" role="alert">
          <div class="files-error-icon">
            <Icon name={errorKind === 'forbidden' ? 'lock' : errorKind === 'notfound' ? 'search' : 'alert'} size={22} />
          </div>
          <div class="files-error-body">
            <h2 class="files-error-title">
              {errorKind === 'forbidden'
                ? 'Access denied'
                : errorKind === 'notfound'
                  ? 'Not found'
                  : 'Could not load folder'}
            </h2>
            <p class="files-error-message">{error}</p>
            <div class="files-error-actions">
              <button type="button" class="btn" onclick={() => (routeReloadTick += 1)}>
                <Icon name="refresh" size={15} /> Retry
              </button>
              {#if dir !== '' && errorKind !== 'notfound'}
                <button type="button" class="btn" onclick={() => go(parentDir(dir))}>
                  Open parent folder
                </button>
              {/if}
              {#if dir !== ''}
                <button type="button" class="btn btn-ghost" onclick={() => go('')}>
                  Back to root
                </button>
              {/if}
            </div>
          </div>
        </div>
      {:else if loading || (refreshing && entries.length === 0)}
        <div class="files-loading">
          <Spinner size={22} label="Loading folder" />
          <span class="muted">Loading folder…</span>
        </div>
      {:else if visible.length === 0}
        <div class="files-empty">
          <EmptyState
            title="This folder is empty"
            description={hasFolderWrite
              ? 'Upload files or create a folder.'
              : 'Nothing here yet.'}
            icon="folder"
          >
            {#if hasFolderWrite}
              <button type="button" class="btn btn-primary" onclick={triggerUpload}>
                <Icon name="upload" size={15} /> Upload files
              </button>
              <button type="button" class="btn" onclick={() => openPrompt('newfile')}>
                <Icon name="filePlus" size={15} /> New file
              </button>
              <button type="button" class="btn" onclick={() => openPrompt('newfolder')}>
                <Icon name="folderPlus" size={15} /> New folder
              </button>
            {/if}
          </EmptyState>
        </div>
      {:else if viewMode === 'grid'}
        <div
          class="files-grid"
          role="listbox"
          tabindex="-1"
          aria-label={`Files in ${dirLabel}`}
          aria-multiselectable="true"
          onclick={onContentClick}
          onkeydown={onContainerKeydown}
        >
          {#each visible as entry (entry.key)}
            <div
              class="file-tile"
              class:folder={entry.isFolder}
              class:selected={isSelected(entry.key)}
              class:dragging={dragging.includes(entry.key)}
              class:drop-target={entry.isFolder && dragTargetEntry === entry.key}
              role="option"
              aria-selected={isSelected(entry.key)}
              tabindex="0"
              data-entry={entry.key}
              title={entry.name}
              draggable={renamingKey !== entry.key}
              onclick={(event) => onEntryClick(entry, event)}
              ondblclick={(event) => onEntryDblClick(entry, event)}
              onpointerdown={(event) => onEntryPointerDown(entry, event)}
              onpointermove={onEntryPointerMove}
              onpointerup={clearPress}
              onpointercancel={clearPress}
              onpointerleave={clearPress}
              onkeydown={(event) => onEntryKeydown(entry, event)}
              ondragstart={(event) => onEntryDragStart(entry, event)}
              ondragend={onEntryDragEnd}
              ondragover={(event) => onFolderDragOver(entry, event)}
              ondragleave={(event) => onFolderDragLeave(entry, event)}
              ondrop={(event) => onFolderDrop(entry, event)}
            >
              <div class="tile-icon"><Icon name={entryIcon(entry)} size={34} /></div>
              {#if renamingKey === entry.key}
                <input
                  class="rename-input"
                  bind:this={renameInput}
                  bind:value={renameDraft}
                  aria-label={`Rename ${entry.name}`}
                  autocomplete="off"
                  spellcheck="false"
                  onclick={(event) => event.stopPropagation()}
                  ondblclick={(event) => event.stopPropagation()}
                  onpointerdown={(event) => event.stopPropagation()}
                  onkeydown={onRenameKeydown}
                  onblur={() => void commitRenameInline()}
                />
              {:else}
                <span class="tile-name" data-name="true">{entry.name}</span>
              {/if}
              <span class="tile-meta">
                {#if entry.isFolder}
                  Folder
                {:else}
                  {entrySizeLabel(entry)} · {entryDateLabel(entry)}
                {/if}
              </span>
            </div>
          {/each}
        </div>
      {:else}
        <div
          class="files-list-wrap"
          role="presentation"
          onclick={onContentClick}
          onkeydown={onContainerKeydown}
        >
          <table class="files-table">
            <thead>
              <tr>
                <th aria-sort={ariaSortFor('name')}>
                  <button type="button" class="th-sort" onclick={() => clickSortHeader('name')}>
                    Name
                    {#if sortKey === 'name'}
                      <Icon name={sortDir === 'asc' ? 'arrowUp' : 'arrowDown'} size={13} />
                    {/if}
                  </button>
                </th>
                <th class="col-size" aria-sort={ariaSortFor('size')}>
                  <button
                    type="button"
                    class="th-sort th-sort-right"
                    onclick={() => clickSortHeader('size')}
                  >
                    Size
                    {#if sortKey === 'size'}
                      <Icon name={sortDir === 'asc' ? 'arrowUp' : 'arrowDown'} size={13} />
                    {/if}
                  </button>
                </th>
                <th class="col-modified" aria-sort={ariaSortFor('uploaded')}>
                  <button
                    type="button"
                    class="th-sort"
                    onclick={() => clickSortHeader('uploaded')}
                  >
                    Modified
                    {#if sortKey === 'uploaded'}
                      <Icon name={sortDir === 'asc' ? 'arrowUp' : 'arrowDown'} size={13} />
                    {/if}
                  </button>
                </th>
                <th class="col-type">Type</th>
              </tr>
            </thead>
            <tbody>
              {#each visible as entry (entry.key)}
                <tr
                  class="file-row"
                  class:selected={isSelected(entry.key)}
                  class:dragging={dragging.includes(entry.key)}
                  class:drop-target={entry.isFolder && dragTargetEntry === entry.key}
                  data-entry={entry.key}
                  aria-selected={isSelected(entry.key)}
                  tabindex="0"
                  draggable={renamingKey !== entry.key}
                  onclick={(event) => onEntryClick(entry, event)}
                  ondblclick={(event) => onEntryDblClick(entry, event)}
                  onpointerdown={(event) => onEntryPointerDown(entry, event)}
                  onpointermove={onEntryPointerMove}
                  onpointerup={clearPress}
                  onpointercancel={clearPress}
                  onpointerleave={clearPress}
                  onkeydown={(event) => onEntryKeydown(entry, event)}
                  ondragstart={(event) => onEntryDragStart(entry, event)}
                  ondragend={onEntryDragEnd}
                  ondragover={(event) => onFolderDragOver(entry, event)}
                  ondragleave={(event) => onFolderDragLeave(entry, event)}
                  ondrop={(event) => onFolderDrop(entry, event)}
                >
                  <td>
                    <div class="row-name-wrap">
                      <span class="row-icon" class:folder={entry.isFolder}>
                        <Icon name={entryIcon(entry)} size={18} />
                      </span>
                      {#if renamingKey === entry.key}
                        <input
                          class="rename-input"
                          bind:this={renameInput}
                          bind:value={renameDraft}
                          aria-label={`Rename ${entry.name}`}
                          autocomplete="off"
                          spellcheck="false"
                          onclick={(event) => event.stopPropagation()}
                          ondblclick={(event) => event.stopPropagation()}
                          onpointerdown={(event) => event.stopPropagation()}
                          onkeydown={onRenameKeydown}
                          onblur={() => void commitRenameInline()}
                        />
                      {:else}
                        <span class="row-name" data-name="true" title={entry.name}>{entry.name}</span>
                      {/if}
                    </div>
                  </td>
                  <td class="cell-size">{entrySizeLabel(entry)}</td>
                  <td class="cell-modified">{entryDateLabel(entry)}</td>
                  <td class="cell-type">{entryTypeLabel(entry)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}

      {#if error === null && !loading && cursor !== null}
        <div class="load-more-row">
          <span class="muted">Showing {entries.length} item{entries.length === 1 ? '' : 's'}</span>
          <button
            type="button"
            class="btn"
            onclick={() => void loadMore()}
            disabled={loadingMore || refreshing || loading}
          >
            {#if loadingMore}
              <Spinner size={14} label="Loading more" />
            {:else}
              <Icon name="chevronDown" size={15} />
            {/if}
            Load more
          </button>
        </div>
      {/if}

      {#if uploadDrag}
        <div class="drop-overlay" aria-hidden="true">
          <Icon name="upload" size={30} />
          <span>Drop files to upload to {dirLabel}</span>
        </div>
      {/if}
    </div>

    <input
      type="file"
      multiple
      hidden
      bind:this={fileInput}
      aria-label="Upload files"
      onchange={() => void onFileInputChange()}
    />

    {#if uploadsVisible && uploads.length > 0}
      <div class="upload-panel" role="status" aria-live="polite">
        <header class="upload-head">
          <strong>{uploadBusy ? 'Uploading' : 'Uploads'}</strong>
          <span class="muted upload-summary">{uploadSummary}</span>
          <button
            type="button"
            class="btn btn-icon btn-ghost"
            aria-label="Dismiss upload status"
            disabled={uploadBusy}
            onclick={dismissUploads}
          >
            <Icon name="close" size={15} />
          </button>
        </header>
        <ul class="upload-list">
          {#each uploads as item (item.id)}
            <li class="upload-item upload-{item.status}">
              <span class="upload-state-icon">
                {#if item.status === 'uploading'}
                  <Spinner size={13} label={`Uploading ${item.name}`} />
                {:else if item.status === 'done'}
                  <Icon name="check" size={14} />
                {:else if item.status === 'error'}
                  <Icon name="alert" size={14} />
                {:else if item.status === 'skipped'}
                  <Icon name="info" size={14} />
                {:else}
                  <span class="upload-dot"></span>
                {/if}
              </span>
              <span class="upload-name" title={item.target}>{item.name}</span>
              <span class="upload-msg" title={item.message}>{item.message}</span>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    <FileFAB bind:open={fabOpen} selectionCount={selectionCount} items={fabItems} />
  {/if}
</section>

{#if promptState !== null}
  <FilePromptDialog
    title={promptTitle}
    label={promptState.mode === 'newfolder' ? 'Folder name' : 'File name'}
    confirmLabel={promptConfirmLabel}
    validate={validateEntryName}
    onsubmit={submitPrompt}
    onclose={() => (promptState = null)}
  />
{/if}

{#if moveDialogOpen}
  <FileMoveDialog
    summary={moveDialogSummary}
    initialValue={dir}
    suggestions={moveSuggestions}
    validate={validateMoveInput}
    onsubmit={submitMove}
    onclose={() => {
      moveDialogOpen = false;
      moveTargets = [];
    }}
  />
{/if}

{#if propsEntry !== null}
  <FilePropertiesDialog entry={propsEntry} onclose={() => (propsEntry = null)} />
{/if}

{#if previewEntry !== null}
  <FilePreviewDialog entry={previewEntry} onclose={() => (previewEntry = null)} />
{/if}

<ConfirmDialog
  open={deleteTargets !== null}
  title={deleteTitle}
  message={deleteMessage}
  confirmLabel="Delete"
  danger={true}
  busy={deleteBusy}
  onconfirm={() => {
    void confirmDelete();
  }}
  oncancel={closeDelete}
/>

<ConfirmDialog
  open={overwritePrompt !== null}
  title={overwritePrompt?.title ?? 'Overwrite file?'}
  message={overwritePrompt?.message ?? ''}
  confirmLabel={overwritePrompt?.confirmLabel ?? 'Overwrite'}
  danger={overwritePrompt?.danger ?? true}
  onconfirm={() => answerOverwrite(true)}
  oncancel={() => answerOverwrite(false)}
/>

<style>
  .files-screen {
    max-width: 1180px;
  }

  .files-explorer {
    position: relative;
    display: flex;
    flex-direction: column;
    min-height: 440px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow-sm);
    overflow: hidden;
  }

  .files-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
  }

  .toolbar-nav {
    display: flex;
    align-items: center;
    gap: 2px;
  }

  .crumbs {
    display: flex;
    align-items: center;
    gap: 1px;
    flex: 1 1 180px;
    min-width: 0;
    flex-wrap: wrap;
  }

  .crumb {
    display: inline-flex;
    align-items: center;
    padding: 5px 8px;
    border: 1px solid transparent;
    border-radius: 7px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  button.crumb:hover {
    background: var(--surface);
    border-color: var(--border);
  }

  button.crumb:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }

  .crumb-current {
    cursor: default;
    font-weight: 650;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .crumb-sep {
    display: inline-flex;
    color: var(--muted);
    flex-shrink: 0;
  }

  .crumb-drop {
    background: var(--primary-soft);
    border-color: var(--primary);
    color: var(--primary-text);
  }

  .toolbar-controls {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-left: auto;
  }

  .sort-select {
    width: auto;
    padding: 6px 8px;
    font-size: 13px;
  }

  .hidden-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 6px;
    font-size: 12.5px;
    color: var(--muted);
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
  }

  .hidden-toggle input {
    accent-color: var(--primary);
    width: 15px;
    height: 15px;
  }

  .view-toggle {
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
  }

  .view-toggle .btn {
    border: 0;
    padding: 5px;
  }

  .view-active {
    background: var(--primary-soft);
    color: var(--primary-text);
  }

  .selection-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-bottom: 1px solid var(--border);
    background: var(--primary-soft);
    font-size: 12.5px;
    color: var(--primary-text);
    flex-wrap: wrap;
  }

  .selection-bar .btn {
    color: var(--primary-text);
  }

  .selection-bar-spacer {
    flex: 1 1 auto;
  }

  .btn-sm {
    padding: 4px 8px;
    font-size: 12.5px;
  }

  .files-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 64px 20px;
  }

  .files-empty {
    padding: 16px;
  }

  .files-empty :global(.empty-state) {
    border: 0;
    box-shadow: none;
  }

  .files-error {
    display: flex;
    align-items: flex-start;
    gap: 14px;
    padding: 40px 24px;
    max-width: 580px;
    margin: 0 auto;
  }

  .files-error-icon {
    width: 46px;
    height: 46px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--danger-soft);
    color: var(--danger-text);
    flex-shrink: 0;
  }

  .files-error-body {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }

  .files-error-title {
    margin: 0;
    font-size: 17px;
  }

  .files-error-message {
    margin: 0;
    color: var(--muted);
    overflow-wrap: anywhere;
  }

  .files-error-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 8px;
  }

  /* ---- Grid view ---- */

  .files-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
    gap: 8px;
    padding: 14px;
    align-content: start;
    flex: 1;
  }

  .file-tile {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 14px 10px 10px;
    border-radius: 10px;
    border: 1px solid transparent;
    cursor: default;
    user-select: none;
    -webkit-user-select: none;
    min-width: 0;
    text-align: center;
    transition: background 0.1s ease, border-color 0.1s ease;
  }

  .file-tile:hover {
    background: var(--surface-2);
  }

  .file-tile:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: -1px;
  }

  .file-tile.selected {
    background: var(--primary-soft);
    border-color: var(--primary);
  }

  .file-tile.dragging {
    opacity: 0.55;
  }

  .file-tile.drop-target {
    border: 2px dashed var(--primary);
    background: var(--primary-soft);
    padding: 13px 9px 9px;
  }

  .tile-icon {
    display: grid;
    place-items: center;
    width: 54px;
    height: 54px;
    border-radius: 12px;
    color: var(--muted);
    flex-shrink: 0;
  }

  .file-tile.folder .tile-icon {
    color: var(--warning);
  }

  .tile-name {
    font-size: 12.5px;
    font-weight: 550;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tile-meta {
    font-size: 11px;
    color: var(--muted);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rename-input {
    width: 100%;
    min-width: 0;
    max-width: 320px;
    padding: 4px 6px;
    border-radius: 6px;
    border: 1px solid var(--primary);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 12.5px;
  }

  .rename-input:focus {
    outline: none;
    box-shadow: 0 0 0 3px var(--focus-ring);
  }

  /* ---- List view ---- */

  .files-list-wrap {
    overflow-x: auto;
    padding: 4px 8px 8px;
    flex: 1;
  }

  .files-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }

  .files-table th {
    text-align: left;
    padding: 8px;
    border-bottom: 1px solid var(--border);
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }

  .th-sort {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 4px;
    margin: -2px -4px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: inherit;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .th-sort:hover {
    color: var(--text);
    background: var(--surface-2);
  }

  .th-sort:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }

  .th-sort-right {
    justify-content: flex-end;
  }

  .col-size {
    width: 90px;
    text-align: right;
  }

  .col-modified {
    width: 150px;
  }

  .col-type {
    width: 100px;
  }

  .file-row {
    cursor: default;
    user-select: none;
    -webkit-user-select: none;
  }

  .file-row td {
    padding: 8px;
    border-bottom: 1px solid var(--border);
    vertical-align: middle;
  }

  .file-row:last-child td {
    border-bottom: none;
  }

  .file-row:hover {
    background: var(--surface-2);
  }

  .file-row:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: -2px;
  }

  .file-row.selected {
    background: var(--primary-soft);
  }

  .file-row.dragging {
    opacity: 0.55;
  }

  .file-row.drop-target {
    outline: 2px dashed var(--primary);
    outline-offset: -2px;
    background: var(--primary-soft);
  }

  .row-name-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 160px;
  }

  .row-icon {
    display: inline-flex;
    color: var(--muted);
    flex-shrink: 0;
  }

  .row-icon.folder {
    color: var(--warning);
  }

  .row-name {
    display: inline-block;
    max-width: 440px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cell-size {
    text-align: right;
    white-space: nowrap;
  }

  .cell-modified {
    white-space: nowrap;
    color: var(--muted);
  }

  .cell-type {
    white-space: nowrap;
    color: var(--muted);
  }

  .load-more-row {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 12px 14px;
    border-top: 1px solid var(--border);
    flex-wrap: wrap;
  }

  .drop-overlay {
    position: absolute;
    inset: 0;
    z-index: 10;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    background: var(--primary-tint);
    border: 2px dashed var(--primary);
    border-radius: inherit;
    color: var(--primary-text);
    font-weight: 600;
    pointer-events: none;
  }

  /* ---- Upload status panel ---- */

  .upload-panel {
    position: fixed;
    left: 18px;
    bottom: 18px;
    z-index: 45;
    width: min(340px, calc(100vw - 36px));
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    box-shadow: var(--shadow-lg);
    overflow: hidden;
  }

  .upload-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 8px 8px 12px;
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
    font-size: 13px;
  }

  .upload-summary {
    flex: 1;
    font-size: 12px;
  }

  .upload-list {
    list-style: none;
    margin: 0;
    padding: 6px;
    max-height: 220px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .upload-item {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 5px 6px;
    border-radius: 7px;
    font-size: 12.5px;
  }

  .upload-state-icon {
    display: inline-flex;
    width: 16px;
    justify-content: center;
    flex-shrink: 0;
    color: var(--muted);
  }

  .upload-done .upload-state-icon {
    color: var(--success-text);
  }

  .upload-error .upload-state-icon {
    color: var(--danger-text);
  }

  .upload-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .upload-msg {
    color: var(--muted);
    font-size: 11.5px;
    flex-shrink: 0;
    max-width: 130px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .upload-error .upload-msg {
    color: var(--danger-text);
  }

  .upload-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--border-strong);
    display: inline-block;
  }

  /* ---- Responsive ---- */

  @media (max-width: 720px) {
    .toolbar-controls {
      margin-left: 0;
      width: 100%;
    }

    .col-type,
    .col-modified,
    .cell-type,
    .cell-modified {
      display: none;
    }

    .files-grid {
      grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
      gap: 4px;
      padding: 8px;
    }

    .file-tile {
      padding: 12px 6px 8px;
      min-height: 104px;
    }

    .file-tile.drop-target {
      padding: 11px 5px 7px;
    }

    .files-error {
      padding: 28px 16px;
    }

    .upload-panel {
      left: 12px;
      right: 12px;
      width: auto;
      bottom: 84px;
    }
  }

  @media (max-width: 480px) {
    .toolbar-nav .btn,
    .toolbar-controls .btn {
      min-height: 40px;
      min-width: 40px;
    }

    .hidden-toggle {
      padding: 8px 4px;
    }

    .row-name {
      max-width: 190px;
    }
  }
</style>
