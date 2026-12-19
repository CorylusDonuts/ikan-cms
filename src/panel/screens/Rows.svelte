<script lang="ts">
  import ConfirmDialog from '../components/ConfirmDialog.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import Spinner from '../components/Spinner.svelte';
  import FilterBuilder from './FilterBuilder.svelte';
  import RowForm from './RowForm.svelte';
  import { ApiError, api } from '../lib/api.ts';
  import { basePath, panelUrl } from '../lib/base.ts';
  import { canTable } from '../lib/capabilities.ts';
  import { errorMessage } from '../lib/format.ts';
  import {
    LIMIT_OPTIONS,
    buildListItemsQuery,
    computePagination,
    isPrimaryKeyColumn,
    isSystemTable,
    parseRowState,
    resolveSort,
    rowsUrl,
    searchableTextColumns,
    sortForColumn,
    toggleSort,
    totalFromMeta,
  } from '../lib/query.ts';
  import type { RowUrlState } from '../lib/query.ts';
  import { displayCell, displayPk, hasRowPk, rowActions, rowPkValue } from '../lib/rows.ts';
  import type { RowFormMode } from '../lib/rows.ts';
  import { handleLinkClick, navigate, router } from '../lib/router.svelte.ts';
  import { sessionStore } from '../lib/session.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { RolePermissions, Row, SortSpec, TableSchema } from '../../types.ts';

  let { params = {}, query = {} }: {
    params?: Record<string, string>;
    query?: Record<string, string>;
  } = $props();

  const EMPTY_PERMS: RolePermissions = { tables: {}, folders: {} };

  const tableName = $derived(params.table ?? '');
  const session = $derived(sessionStore.session);
  const perms = $derived(session !== null ? session.permissions : EMPTY_PERMS);
  const base = basePath();

  // ---- Schema loading (follows the :table route param) ----

  let schemaTables = $state.raw<TableSchema[] | null>(null);
  let schemaLoading = $state(true);
  let schemaError = $state<string | null>(null);
  let schemaSeq = 0;

  // ---- Row data ----

  let rows = $state.raw<Row[]>([]);
  let total = $state<number | null>(null);
  let effectiveLimit = $state(50);
  let rowsLoading = $state(false);
  let rowsError = $state<string | null>(null);
  let hasLoaded = $state(false);
  let rowsSeq = 0;
  let reloadTick = $state(0);

  // ---- UI state ----

  let searchText = $state('');
  let filterOpen = $state(false);
  let formMode = $state<RowFormMode | null>(null);
  let formRow = $state.raw<Row | null>(null);
  let deleteTarget = $state.raw<Row | null>(null);
  let deleteBusy = $state(false);

  async function loadSchemaFor(name: string): Promise<void> {
    void name;
    const seq = ++schemaSeq;
    schemaLoading = true;
    schemaError = null;
    schemaTables = null;
    rows = [];
    total = null;
    rowsError = null;
    hasLoaded = false;
    rowsLoading = false;
    rowsSeq += 1;
    filterOpen = false;
    formMode = null;
    formRow = null;
    deleteTarget = null;
    deleteBusy = false;
    try {
      const result = await api.schema();
      if (seq !== schemaSeq) return;
      schemaTables = result;
    } catch (err) {
      if (seq !== schemaSeq) return;
      schemaError = errorMessage(err);
    } finally {
      if (seq === schemaSeq) schemaLoading = false;
    }
  }

  $effect(() => {
    const name = tableName;
    if (name === '') return;
    void loadSchemaFor(name);
  });

  const table = $derived.by((): TableSchema | null => {
    if (schemaTables === null) return null;
    const target = tableName.toLowerCase();
    return schemaTables.find((schema) => schema.name.toLowerCase() === target) ?? null;
  });
  const canRead = $derived(table !== null && canTable(perms, table.name, 'read'));
  const actions = $derived(table !== null ? rowActions(table, perms) : null);
  const systemTable = $derived(table !== null && isSystemTable(table.name));
  const canEditSchema = $derived(
    table !== null &&
      !systemTable &&
      (canTable(perms, table.name, 'write') || canTable(perms, table.name, 'delete')),
  );

  // ---- URL state (derived from the route query prop) ----

  const urlState = $derived(parseRowState(query));
  const effectiveSort = $derived(table !== null ? resolveSort(urlState.sort, table) : []);
  const activeLimit = $derived(
    Number.isFinite(effectiveLimit) && effectiveLimit > 0 ? effectiveLimit : urlState.limit,
  );
  const pagination = $derived(
    computePagination(total, activeLimit, urlState.offset, rows.length),
  );
  const canSearch = $derived(table !== null && searchableTextColumns(table).length > 0);
  const hasActiveFilter = $derived(urlState.filter.trim() !== '');
  const hasActiveSearch = $derived(urlState.q.trim() !== '');
  const showActions = $derived(
    actions !== null && (actions.canEdit || actions.canDelete),
  );

  const emptyTitle = $derived(
    hasActiveFilter || hasActiveSearch ? 'No matching rows.' : 'No rows yet.',
  );

  $effect(() => {
    searchText = urlState.q;
  });

  type RowLoadParams = {
    q: string;
    filter: string;
    sort: SortSpec[];
    limit: number;
    offset: number;
  };

  async function loadRows(active: TableSchema, opts: RowLoadParams): Promise<void> {
    const seq = ++rowsSeq;
    rowsLoading = true;
    rowsError = null;
    // Reset to the requested limit. The server may clamp it via meta.limit.
    effectiveLimit = opts.limit;
    try {
      const listQuery = buildListItemsQuery(
        {
          q: opts.q,
          filter: opts.filter,
          sort: opts.sort,
          limit: opts.limit,
          offset: opts.offset,
        },
        active,
      );
      const res = await api.listItems(active.name, listQuery);
      if (seq !== rowsSeq) return;
      rows = res.data;
      total = totalFromMeta(res.meta);
      const servedLimit = res.meta !== undefined ? res.meta.limit : undefined;
      effectiveLimit =
        typeof servedLimit === 'number' && Number.isFinite(servedLimit) && servedLimit > 0
          ? Math.floor(servedLimit)
          : opts.limit;
      hasLoaded = true;
    } catch (err) {
      if (seq !== rowsSeq) return;
      // Keep the previous rows visible and show the error inline.
      rowsError = errorMessage(err);
      hasLoaded = true;
    } finally {
      if (seq === rowsSeq) rowsLoading = false;
    }
  }

  $effect(() => {
    const active = table;
    if (active === null || !canRead) return;
    const current = urlState;
    const sort = resolveSort(current.sort, active);
    const q = current.q;
    const filter = current.filter;
    const limit = current.limit;
    const offset = current.offset;
    const tick = reloadTick;
    void tick;
    void loadRows(active, { q, filter, sort, limit, offset });
  });

  function applyState(patch: Partial<RowUrlState>, opts: { resetOffset?: boolean } = {}): void {
    const current = parseRowState(router.route.query);
    const next: RowUrlState = { ...current, ...patch };
    if (opts.resetOffset === true) next.offset = 0;
    navigate(rowsUrl(tableName, next), { replace: true });
  }

  function handleRefresh(): void {
    reloadTick += 1;
  }

  function sortFor(column: string): 'asc' | 'desc' | null {
    return sortForColumn(effectiveSort, column);
  }

  function ariaSortFor(column: string): 'ascending' | 'descending' | 'none' {
    const direction = sortFor(column);
    if (direction === 'asc') return 'ascending';
    if (direction === 'desc') return 'descending';
    return 'none';
  }

  function handleSort(column: string): void {
    const next = toggleSort(effectiveSort, column);
    applyState({ sort: next }, { resetOffset: true });
  }

  function handleSearchSubmit(event: SubmitEvent): void {
    event.preventDefault();
    applyState({ q: searchText.trim() }, { resetOffset: true });
  }

  function clearSearch(): void {
    searchText = '';
    applyState({ q: '' }, { resetOffset: true });
  }

  function clearAllFilters(): void {
    searchText = '';
    applyState({ q: '', filter: '' }, { resetOffset: true });
  }

  function handleFilterApply(expression: string): void {
    filterOpen = false;
    applyState({ filter: expression }, { resetOffset: true });
  }

  function handleFilterClear(): void {
    filterOpen = false;
    applyState({ filter: '' }, { resetOffset: true });
  }

  function handleLimitChange(event: Event): void {
    const value = Number((event.currentTarget as HTMLSelectElement).value);
    if (!LIMIT_OPTIONS.includes(value)) return;
    applyState({ limit: value }, { resetOffset: true });
  }

  function goPrevPage(): void {
    if (urlState.offset <= 0) return;
    applyState({ offset: pagination.prevOffset });
  }

  function goNextPage(): void {
    if (!pagination.hasNext) return;
    applyState({ offset: pagination.nextOffset });
  }

  function rowPkLabel(row: Row): string {
    if (table === null) return '';
    return displayPk(rowPkValue(table, row));
  }

  function canEditRow(row: Row): boolean {
    return table !== null && actions !== null && actions.canEdit && hasRowPk(table, row);
  }

  function canDeleteRow(row: Row): boolean {
    return table !== null && actions !== null && actions.canDelete && hasRowPk(table, row);
  }

  // ---- Row form modal ----

  function openAdd(): void {
    formRow = null;
    formMode = 'create';
  }

  function openEdit(row: Row): void {
    formRow = row;
    formMode = 'edit';
  }

  function closeForm(): void {
    if (formMode === null) return;
    formMode = null;
    formRow = null;
  }

  function handleSaved(saved: Row): void {
    void saved;
    const wasCreate = formMode === 'create';
    closeForm();
    toast(wasCreate ? 'Row created' : 'Row updated', 'success');
    reloadTick += 1;
  }

  // ---- Delete confirm modal ----

  const deleteMessage = $derived.by((): string => {
    if (deleteTarget === null || table === null) return '';
    const pkName = actions?.pkColumn ?? table.primaryKey[0] ?? 'row';
    const pk = rowPkValue(table, deleteTarget);
    return `Delete the row where ${pkName} = ${displayPk(pk)} from "${table.name}"? This cannot be undone.`;
  });

  function askDelete(row: Row): void {
    deleteBusy = false;
    deleteTarget = row;
  }

  function cancelDelete(): void {
    if (deleteBusy) return;
    deleteTarget = null;
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteTarget;
    const active = table;
    if (target === null || active === null || deleteBusy) return;
    const pk = rowPkValue(active, target);
    if (pk === undefined) {
      deleteTarget = null;
      toast('Cannot delete: row has no primary key value.', 'error');
      return;
    }
    deleteBusy = true;
    try {
      await api.deleteItem(active.name, pk);
      deleteBusy = false;
      deleteTarget = null;
      toast('Row deleted', 'success');
      if (rows.length <= 1 && urlState.offset > 0) {
        applyState({ offset: pagination.prevOffset });
      } else {
        reloadTick += 1;
      }
    } catch (err) {
      deleteBusy = false;
      deleteTarget = null;
      toast(errorMessage(err), 'error');
      if (err instanceof ApiError && err.status === 404) {
        reloadTick += 1;
      }
    }
  }
</script>

<section class="screen rows-screen">
  <header class="screen-header">
    <div class="rows-heading">
      <a class="back-link" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
        <Icon name="arrowLeft" size={15} />
        Tables
      </a>
      <h1>{table !== null ? table.name : tableName !== '' ? tableName : 'Rows'}</h1>
      {#if table !== null}
        <p class="muted">
          {table.columns.length}
          {table.columns.length === 1 ? 'column' : 'columns'} ·
          {#if table.primaryKey.length === 1}
            PK: {table.primaryKey[0]}
          {:else if table.primaryKey.length > 1}
            Composite PK: {table.primaryKey.join(', ')}
          {:else}
            no primary key
          {/if}
          {#if systemTable} · System{/if}
        </p>
      {/if}
    </div>
    {#if table !== null && canRead && actions !== null && actions.canAdd}
      <div class="rows-header-actions">
        <button type="button" class="btn btn-primary" onclick={openAdd}>
          <Icon name="plus" size={16} />
          Add row
        </button>
      </div>
    {/if}
  </header>

  {#if schemaLoading && schemaTables === null}
    <div class="card loading-card" role="status" aria-live="polite">
      <Spinner size={26} label="Loading table schema" />
      <p class="muted">Loading table…</p>
    </div>
  {:else if schemaError !== null}
    <div class="card loading-card" role="alert">
      <div class="empty-icon"><Icon name="alert" size={26} /></div>
      <h2 class="empty-title">Could not load table</h2>
      <p class="empty-description">{schemaError}</p>
      <div class="empty-buttons">
        <button
          type="button"
          class="btn btn-primary"
          onclick={() => loadSchemaFor(tableName)}
        >
          <Icon name="refresh" size={15} />
          Retry
        </button>
        <a class="btn" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
          Back to tables
        </a>
      </div>
    </div>
  {:else if table === null}
    <EmptyState title="Table not found." icon="alert">
      <a class="btn btn-primary" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
        Back to tables
      </a>
    </EmptyState>
  {:else if !canRead}
    <EmptyState title="Read permission required." icon="lock">
      <div class="empty-buttons">
        <a class="btn btn-primary" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
          Back to tables
        </a>
        {#if canEditSchema}
          <a
            class="btn"
            href={panelUrl(base, `/tables/${encodeURIComponent(table.name)}/edit`)}
            onclick={handleLinkClick}
          >
            <Icon name="edit" size={15} />
            Edit schema
          </a>
        {/if}
      </div>
    </EmptyState>
  {:else}
    {#if actions !== null && actions.readOnlyBanner !== null}
      <div class="info-banner" role="note">
        <Icon name="info" size={16} />
        <span>Rows are read-only.</span>
      </div>
    {/if}

    <div class="card rows-toolbar">
      {#if canSearch}
        <form class="search-form" role="search" onsubmit={handleSearchSubmit}>
          <label class="sr-only" for="rows-search">Search</label>
          <input
            id="rows-search"
            class="input search-input"
            type="search"
            placeholder="Search…"
            autocomplete="off"
            bind:value={searchText}
          />
          <button type="submit" class="btn" aria-label="Apply search">
            <Icon name="search" size={15} />
            Search
          </button>
          {#if searchText !== '' || hasActiveSearch}
            <button
              type="button"
              class="btn btn-ghost btn-icon"
              aria-label="Clear search"
              title="Clear search"
              onclick={clearSearch}
            >
              <Icon name="close" size={15} />
            </button>
          {/if}
        </form>
      {/if}

      <div class="toolbar-actions">
        <button
          type="button"
          class="btn"
          class:btn-active={hasActiveFilter}
          aria-label={hasActiveFilter ? 'Edit active filter' : 'Add filter'}
          onclick={() => (filterOpen = true)}
        >
          <Icon name="edit" size={15} />
          Filter
          {#if hasActiveFilter}
            <span class="badge filter-badge">active</span>
          {/if}
        </button>

        <button
          type="button"
          class="btn"
          onclick={handleRefresh}
          disabled={rowsLoading}
          aria-label="Refresh rows"
        >
          {#if rowsLoading}
            <Spinner size={14} label="Refreshing rows" />
          {:else}
            <Icon name="refresh" size={15} />
          {/if}
          Refresh
        </button>

        <label class="limit-label" for="rows-limit">
          <span class="limit-text">Rows per page</span>
          <select
            id="rows-limit"
            class="input limit-select"
            value={String(urlState.limit)}
            onchange={handleLimitChange}
          >
            {#each LIMIT_OPTIONS as option (option)}
              <option value={String(option)}>{option}</option>
            {/each}
          </select>
        </label>
      </div>
    </div>

    {#if hasActiveFilter}
      <div class="active-filter">
        <span class="active-filter-label">Filter</span>
        <code class="active-filter-code">{urlState.filter}</code>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          onclick={() => applyState({ filter: '' }, { resetOffset: true })}
        >
          Clear filter
        </button>
      </div>
    {/if}

    {#if rowsError !== null}
      <div class="form-error rows-error" role="alert">
        <Icon name="alert" size={16} />
        <span class="rows-error-text">{rowsError}</span>
        <button type="button" class="btn btn-sm" onclick={handleRefresh}>Retry</button>
      </div>
    {/if}

    {#if rows.length > 0}
      <div class="table-scroll">
        <table class="data-table">
          <caption class="sr-only">Rows of {table.name}</caption>
          <thead>
            <tr>
              {#each table.columns as column (column.name)}
                {@const dir = sortFor(column.name)}
                {@const pk = isPrimaryKeyColumn(table, column)}
                <th scope="col" class:pk-col={pk} aria-sort={ariaSortFor(column.name)}>
                  <button
                    type="button"
                    class="sort-btn"
                    class:sorted={dir !== null}
                    title={`Sort by ${column.name}`}
                    onclick={() => handleSort(column.name)}
                  >
                    {#if pk}
                      <span class="pk-mark" title="Primary key">
                        <Icon name="key" size={12} />
                        <span class="sr-only">Primary key</span>
                      </span>
                    {/if}
                    <span class="col-name">{column.name}</span>
                    {#if column.generated === true}
                      <span class="badge gen-badge" title="Generated">generated</span>
                    {/if}
                    {#if dir === 'asc'}
                      <span class="sort-ind" aria-hidden="true">▲</span>
                    {:else if dir === 'desc'}
                      <span class="sort-ind" aria-hidden="true">▼</span>
                    {/if}
                  </button>
                </th>
              {/each}
              {#if showActions}
                <th scope="col" class="actions-head">Actions</th>
              {/if}
            </tr>
          </thead>
          <tbody>
            {#each rows as row, rowIndex (rowIndex)}
              <tr>
                {#each table.columns as column (column.name)}
                  {@const cell = displayCell(row[column.name])}
                  <td
                    class="cell"
                    class:cell-null={cell.isNull}
                    class:cell-num={cell.kind === 'number'}
                  >
                    {#if cell.kind === 'null'}
                      <span class="null-value">NULL</span>
                    {:else if cell.kind === 'blob'}
                      <span class="badge blob-badge" title={cell.title ?? 'BLOB'}>{cell.text}</span>
                    {:else if cell.kind === 'number'}
                      <span class="cell-number">{cell.text}</span>
                    {:else}
                      <span class="cell-text" title={cell.title ?? cell.text}>{cell.text}</span>
                    {/if}
                  </td>
                {/each}
                {#if showActions}
                  <td class="actions-cell">
                    <div class="actions-wrap">
                      {#if canEditRow(row)}
                        <button
                          type="button"
                          class="btn btn-sm"
                          aria-label={`Edit row ${rowPkLabel(row)}`}
                          title="Edit row"
                          onclick={() => openEdit(row)}
                        >
                          <Icon name="edit" size={14} />
                          Edit
                        </button>
                      {/if}
                      {#if canDeleteRow(row)}
                        <button
                          type="button"
                          class="btn btn-sm btn-danger-outline"
                          aria-label={`Delete row ${rowPkLabel(row)}`}
                          title="Delete row"
                          onclick={() => askDelete(row)}
                        >
                          <Icon name="trash" size={14} />
                          Delete
                        </button>
                      {/if}
                    </div>
                  </td>
                {/if}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if !hasLoaded}
      <div class="card loading-card" role="status" aria-live="polite">
        <Spinner size={26} label="Loading rows" />
        <p class="muted">Loading rows…</p>
      </div>
    {:else if rowsError === null}
      <EmptyState title={emptyTitle} icon="table">
        <div class="empty-buttons">
          {#if actions !== null && actions.canAdd}
            <button type="button" class="btn btn-primary" onclick={openAdd}>
              <Icon name="plus" size={16} />
              Add row
            </button>
          {/if}
          {#if hasActiveFilter || hasActiveSearch}
            <button type="button" class="btn" onclick={clearAllFilters}>
              Clear search and filter
            </button>
          {/if}
        </div>
      </EmptyState>
    {/if}

    {#if hasLoaded}
      <div class="pagination-bar">
        <div class="pagination-info">
          <span class="range-label" aria-live="polite">{pagination.range.label}</span>
          {#if pagination.pages !== null}
            <span class="page-label">Page {pagination.page} of {pagination.pages}</span>
          {/if}
        </div>
        <div class="pagination-buttons">
          <button
            type="button"
            class="btn btn-sm"
            onclick={goPrevPage}
            disabled={!pagination.hasPrev || rowsLoading}
            aria-label="Previous page"
          >
            <Icon name="arrowLeft" size={15} />
            Prev
          </button>
          <button
            type="button"
            class="btn btn-sm"
            onclick={goNextPage}
            disabled={!pagination.hasNext || rowsLoading}
            aria-label="Next page"
          >
            Next
            <Icon name="arrowRight" size={15} />
          </button>
        </div>
      </div>
    {/if}
  {/if}

  {#if filterOpen && table !== null}
    <FilterBuilder
      open
      schema={table}
      initialFilter={urlState.filter}
      onapply={handleFilterApply}
      onclear={handleFilterClear}
      onclose={() => (filterOpen = false)}
    />
  {/if}

  {#if formMode !== null && table !== null}
    <RowForm
      schema={table}
      mode={formMode}
      row={formRow}
      onClose={closeForm}
      onSaved={handleSaved}
    />
  {/if}

  {#if deleteTarget !== null && table !== null}
    <ConfirmDialog
      open
      title="Delete row"
      message={deleteMessage}
      confirmLabel="Delete row"
      busy={deleteBusy}
      onconfirm={() => {
        void confirmDelete();
      }}
      oncancel={cancelDelete}
    />
  {/if}
</section>

<style>
  .rows-heading {
    min-width: 0;
  }

  .back-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 6px;
    color: var(--muted);
    font-size: 12.5px;
    font-weight: 600;
    text-decoration: none;
  }

  .back-link:hover {
    color: var(--text);
  }

  .rows-heading h1 {
    overflow-wrap: anywhere;
  }

  .rows-header-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .loading-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    min-height: 190px;
    text-align: center;
  }

  .empty-buttons {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .info-banner {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin-bottom: 12px;
    padding: 10px 12px;
    border: 1px solid var(--info-border);
    border-radius: var(--radius-sm);
    background: var(--info-soft);
    color: var(--text);
    font-size: 13px;
    line-height: 1.45;
  }

  .rows-toolbar {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 12px;
    padding: 10px 12px;
  }

  .search-form {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1 1 260px;
    min-width: 180px;
  }

  .search-input {
    flex: 1;
    min-width: 0;
  }

  .toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-left: auto;
  }

  .btn-active {
    border-color: var(--primary);
    color: var(--primary-text);
    background: var(--primary-soft);
  }

  .filter-badge {
    font-size: 10px;
    padding: 1px 6px;
    color: var(--primary-text);
    background: var(--surface);
    border-color: var(--info-border);
  }

  .limit-label {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .limit-text {
    color: var(--muted);
    font-size: 12px;
    white-space: nowrap;
  }

  .limit-select {
    width: auto;
    padding: 7px 8px;
    font-size: 13px;
  }

  .active-filter {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
    padding: 7px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    min-width: 0;
  }

  .active-filter-label {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
    flex-shrink: 0;
  }

  .active-filter-code {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .rows-error {
    align-items: center;
    margin-bottom: 12px;
  }

  .rows-error-text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .table-scroll {
    overflow: auto;
    max-height: max(260px, calc(100vh - 320px));
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .data-table {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    font-size: 13px;
  }

  .data-table thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    padding: 0;
    background: var(--surface-2);
    border-bottom: 1px solid var(--border);
    text-align: left;
    vertical-align: middle;
  }

  .sort-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    width: 100%;
    padding: 9px 10px;
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
  }

  .sort-btn:hover {
    background: var(--surface);
    color: var(--text);
  }

  .sort-btn:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: -2px;
  }

  .sort-btn.sorted {
    color: var(--text);
  }

  .col-name {
    font-family: var(--font-mono);
    font-size: 11.5px;
  }

  .sort-ind {
    font-size: 9px;
    line-height: 1;
    color: var(--primary-text);
  }

  .pk-mark {
    display: inline-flex;
    align-items: center;
    color: var(--primary-text);
  }

  .gen-badge {
    padding: 1px 6px;
    font-size: 10px;
  }

  .actions-head {
    padding: 9px 10px !important;
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }

  .data-table tbody td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    vertical-align: top;
    min-width: 84px;
  }

  .data-table tbody tr:last-child td {
    border-bottom: 0;
  }

  .data-table tbody tr:hover td {
    background: var(--surface-2);
  }

  .cell-num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .null-value {
    color: var(--muted);
    font-size: 12px;
    font-style: italic;
  }

  .cell-text {
    display: block;
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .blob-badge {
    font-family: var(--font-mono);
    font-size: 10px;
    letter-spacing: 0.04em;
  }

  .actions-cell {
    width: 1%;
    white-space: nowrap;
  }

  .actions-wrap {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .btn-sm {
    padding: 5px 8px;
    font-size: 12px;
  }

  .btn-danger-outline {
    color: var(--danger-text);
    border-color: var(--danger-border);
    background: var(--surface);
  }

  .btn-danger-outline:hover:not(:disabled) {
    background: var(--danger-soft);
    border-color: var(--danger-text);
  }

  .pagination-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    margin-top: 12px;
  }

  .pagination-info {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    font-size: 13px;
  }

  .range-label {
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .page-label {
    color: var(--muted);
  }

  .pagination-buttons {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  @media (max-width: 640px) {
    .toolbar-actions {
      margin-left: 0;
    }

    .table-scroll {
      max-height: max(220px, calc(100vh - 380px));
    }
  }
</style>
