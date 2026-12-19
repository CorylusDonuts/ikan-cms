<script lang="ts">
  import { untrack } from 'svelte';
  import ConfirmDialog from '../components/ConfirmDialog.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import SchemaColumnFields from '../components/SchemaColumnFields.svelte';
  import SchemaIndexFields from '../components/SchemaIndexFields.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { api } from '../lib/api.ts';
  import { basePath, panelUrl } from '../lib/base.ts';
  import { canTable } from '../lib/capabilities.ts';
  import { errorMessage } from '../lib/format.ts';
  import { handleLinkClick, navigate } from '../lib/router.svelte.ts';
  import { sessionStore } from '../lib/session.svelte.ts';
  import {
    buildColumnSpec,
    buildIndexSpec,
    buildTableSpec,
    columnDropDisabledReason,
    columnFlagLabels,
    confirmDropTable,
    findSchemaByName,
    indexAutoName,
    indexLabel,
    isAutoIndex,
    isSystemSchemaName,
    newColumnDraft,
    newIndexDraft,
  } from '../lib/schema-editor.ts';
  import type { ColumnDraft, IndexDraft } from '../lib/schema-editor.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type {
    ColumnSchema,
    IndexSchema,
    RolePermissions,
    TableSchema,
  } from '../../types.ts';

  let { params = {} }: {
    params?: Record<string, string>;
    query?: Record<string, string>;
  } = $props();

  const EMPTY_PERMS: RolePermissions = { tables: {}, folders: {} };
  const FLAG_TITLES: Record<string, string> = {
    PK: 'Primary key',
    AI: 'Auto-increment',
    NN: 'NOT NULL',
    GEN: 'Generated column',
  };

  const base = basePath();
  const isEdit = $derived(params.table !== undefined);
  const routeTable = $derived(params.table ?? '');
  const session = $derived(sessionStore.session);
  const perms = $derived(session !== null ? session.permissions : EMPTY_PERMS);

  function flagTitle(flag: string): string {
    return FLAG_TITLES[flag] ?? flag;
  }

  // ---- Create mode state ----

  let tableName = $state('');
  let columnDrafts = $state<ColumnDraft[]>([newColumnDraft()]);
  let indexDrafts = $state<IndexDraft[]>([]);
  let showCreateErrors = $state(false);
  let creating = $state(false);
  let createError = $state('');

  const createValidation = $derived(buildTableSpec(tableName, columnDrafts, indexDrafts));
  const createErrors = $derived(createValidation.ok ? null : createValidation.errors);
  const createColumnNames = $derived(
    columnDrafts.map((draft) => draft.name).filter((name) => name !== ''),
  );

  function resetCreateState(): void {
    loadSeq += 1;
    tableName = '';
    columnDrafts = [newColumnDraft()];
    indexDrafts = [];
    showCreateErrors = false;
    creating = false;
    createError = '';
  }

  function addCreateColumn(): void {
    columnDrafts = [...columnDrafts, newColumnDraft()];
  }

  function removeCreateColumn(index: number): void {
    columnDrafts = columnDrafts.filter((_, i) => i !== index);
  }

  function moveCreateColumn(index: number, delta: -1 | 1): void {
    const target = index + delta;
    if (target < 0 || target >= columnDrafts.length) return;
    const next = [...columnDrafts];
    const item = next[index];
    if (item === undefined) return;
    next.splice(index, 1);
    next.splice(target, 0, item);
    columnDrafts = next;
  }

  function updateCreateColumn(index: number, patch: Partial<ColumnDraft>): void {
    columnDrafts = columnDrafts.map((draft, i) => {
      if (i !== index) {
        if (patch.primaryKey === true && (draft.primaryKey || draft.autoIncrement)) {
          return { ...draft, primaryKey: false, autoIncrement: false };
        }
        return draft;
      }
      const next: ColumnDraft = { ...draft, ...patch };
      if (patch.type !== undefined && patch.type.trim().toUpperCase() !== 'INTEGER') {
        next.autoIncrement = false;
      }
      if (!next.primaryKey) next.autoIncrement = false;
      return next;
    });
  }

  function addCreateIndex(): void {
    indexDrafts = [...indexDrafts, newIndexDraft()];
  }

  function removeCreateIndex(index: number): void {
    indexDrafts = indexDrafts.filter((_, i) => i !== index);
  }

  function updateCreateIndex(index: number, patch: Partial<IndexDraft>): void {
    indexDrafts = indexDrafts.map((draft, i) => (i === index ? { ...draft, ...patch } : draft));
  }

  async function handleCreateSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (creating) return;
    showCreateErrors = true;
    createError = '';
    const validation = buildTableSpec(tableName, columnDrafts, indexDrafts);
    if (!validation.ok) return;
    creating = true;
    try {
      const created = await api.createTable(validation.spec);
      creating = false;
      toast(`Table "${created.name}" created`, 'success');
      navigate(`/tables/${encodeURIComponent(created.name)}`);
    } catch (err) {
      creating = false;
      createError = errorMessage(err);
    }
  }

  // ---- Edit mode state ----

  let schemaTables = $state.raw<TableSchema[] | null>(null);
  let schemaLoading = $state(true);
  let schemaError = $state<string | null>(null);
  let refreshing = $state(false);
  let loadSeq = 0;

  const schema = $derived(
    isEdit && schemaTables !== null ? findSchemaByName(schemaTables, routeTable) : null,
  );
  const schemaColumnNames = $derived(
    schema !== null ? schema.columns.map((column) => column.name) : [],
  );
  const systemTable = $derived(schema !== null && isSystemSchemaName(schema.name));
  const canWrite = $derived(
    schema !== null && !systemTable && canTable(perms, schema.name, 'write'),
  );
  const canDelete = $derived(
    schema !== null && !systemTable && canTable(perms, schema.name, 'delete'),
  );
  const readOnlyNotice = $derived(
    schema !== null && !systemTable && !canWrite && !canDelete,
  );

  async function loadSchema(initial: boolean): Promise<void> {
    const seq = ++loadSeq;
    schemaError = null;
    if (initial) {
      schemaLoading = true;
      schemaTables = null;
    } else {
      refreshing = true;
    }
    try {
      const result = await api.schema();
      if (seq !== loadSeq) return;
      schemaTables = result;
      schemaError = null;
    } catch (err) {
      if (seq !== loadSeq) return;
      schemaError = errorMessage(err);
    } finally {
      if (seq === loadSeq) {
        schemaLoading = false;
        refreshing = false;
      }
    }
  }

  function applyUpdatedSchema(updated: TableSchema): void {
    schemaError = null;
    const current = schemaTables;
    if (current === null) {
      schemaTables = [updated];
      return;
    }
    const lower = updated.name.toLowerCase();
    let found = false;
    const next = current.map((entry) => {
      if (entry.name.toLowerCase() !== lower) return entry;
      found = true;
      return updated;
    });
    schemaTables = found ? next : [...current, updated];
  }

  // ---- Add column modal ----

  let addColumnOpen = $state(false);
  let addColumnDraft = $state<ColumnDraft>(newColumnDraft());
  let addColumnShowErrors = $state(false);
  let addColumnBusy = $state(false);
  let addColumnError = $state('');

  const addColumnValidation = $derived(buildColumnSpec(addColumnDraft, { mode: 'addColumn' }));
  const addColumnErrors = $derived(
    addColumnValidation.ok ? {} : addColumnValidation.errors,
  );

  function openAddColumn(): void {
    addColumnDraft = newColumnDraft();
    addColumnShowErrors = false;
    addColumnBusy = false;
    addColumnError = '';
    addColumnOpen = true;
  }

  function closeAddColumn(): void {
    if (addColumnBusy) return;
    addColumnOpen = false;
    addColumnError = '';
    addColumnShowErrors = false;
  }

  function updateAddColumnDraft(patch: Partial<ColumnDraft>): void {
    addColumnDraft = { ...addColumnDraft, ...patch };
  }

  async function handleAddColumnSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const active = schema;
    if (active === null || addColumnBusy) return;
    addColumnShowErrors = true;
    addColumnError = '';
    const validation = buildColumnSpec(addColumnDraft, { mode: 'addColumn' });
    if (!validation.ok) return;
    addColumnBusy = true;
    try {
      const updated = await api.addColumn(active.name, validation.spec);
      applyUpdatedSchema(updated);
      addColumnBusy = false;
      addColumnOpen = false;
      toast(`Column "${validation.spec.name}" added`, 'success');
    } catch (err) {
      addColumnBusy = false;
      addColumnError = errorMessage(err);
    }
  }

  // ---- Drop column ----

  let dropColumnTarget = $state.raw<ColumnSchema | null>(null);
  let dropColumnBusy = $state(false);

  function openDropColumn(column: ColumnSchema): void {
    dropColumnBusy = false;
    dropColumnTarget = column;
  }

  function cancelDropColumn(): void {
    if (dropColumnBusy) return;
    dropColumnTarget = null;
  }

  async function confirmDropColumn(): Promise<void> {
    const active = schema;
    const target = dropColumnTarget;
    if (active === null || target === null || dropColumnBusy) return;
    dropColumnBusy = true;
    try {
      const updated = await api.dropColumn(active.name, target.name);
      applyUpdatedSchema(updated);
      dropColumnBusy = false;
      dropColumnTarget = null;
      toast(`Column "${target.name}" dropped`, 'success');
    } catch (err) {
      dropColumnBusy = false;
      dropColumnTarget = null;
      toast(errorMessage(err), 'error');
    }
  }

  // ---- Create index modal ----

  let createIndexOpen = $state(false);
  let indexDraft = $state<IndexDraft>(newIndexDraft());
  let createIndexShowErrors = $state(false);
  let createIndexBusy = $state(false);
  let createIndexError = $state('');

  const createIndexValidation = $derived(
    buildIndexSpec(indexDraft, schema !== null ? schema.name : '', schemaColumnNames),
  );
  const createIndexErrors = $derived(
    createIndexValidation.ok ? {} : createIndexValidation.errors,
  );

  function openCreateIndex(): void {
    indexDraft = newIndexDraft();
    createIndexShowErrors = false;
    createIndexBusy = false;
    createIndexError = '';
    createIndexOpen = true;
  }

  function closeCreateIndex(): void {
    if (createIndexBusy) return;
    createIndexOpen = false;
    createIndexError = '';
    createIndexShowErrors = false;
  }

  function updateIndexDraft(patch: Partial<IndexDraft>): void {
    indexDraft = { ...indexDraft, ...patch };
  }

  async function handleCreateIndexSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const active = schema;
    if (active === null || createIndexBusy) return;
    createIndexShowErrors = true;
    createIndexError = '';
    const validation = buildIndexSpec(indexDraft, active.name, active.columns.map((c) => c.name));
    if (!validation.ok) return;
    createIndexBusy = true;
    try {
      const updated = await api.createIndex(active.name, validation.spec);
      applyUpdatedSchema(updated);
      createIndexBusy = false;
      createIndexOpen = false;
      const name =
        validation.spec.name ?? indexAutoName(active.name, validation.spec.columns);
      toast(`Index "${name}" created`, 'success');
    } catch (err) {
      createIndexBusy = false;
      createIndexError = errorMessage(err);
    }
  }

  // ---- Drop index ----

  let dropIndexTarget = $state.raw<IndexSchema | null>(null);
  let dropIndexBusy = $state(false);

  function openDropIndex(index: IndexSchema): void {
    if (isAutoIndex(index.name)) return;
    dropIndexBusy = false;
    dropIndexTarget = index;
  }

  function cancelDropIndex(): void {
    if (dropIndexBusy) return;
    dropIndexTarget = null;
  }

  async function confirmDropIndex(): Promise<void> {
    const active = schema;
    const target = dropIndexTarget;
    if (active === null || target === null || dropIndexBusy) return;
    dropIndexBusy = true;
    try {
      const updated = await api.dropIndex(active.name, target.name);
      applyUpdatedSchema(updated);
      dropIndexBusy = false;
      dropIndexTarget = null;
      toast(`Index "${target.name}" dropped`, 'success');
    } catch (err) {
      dropIndexBusy = false;
      dropIndexTarget = null;
      toast(errorMessage(err), 'error');
    }
  }

  // ---- Drop table ----

  let dropTableOpen = $state(false);
  let dropTableTyped = $state('');
  let dropTableBusy = $state(false);
  let dropTableError = $state('');

  const dropTableConfirmOk = $derived(
    schema !== null && confirmDropTable(schema.name, dropTableTyped),
  );

  function openDropTable(): void {
    dropTableTyped = '';
    dropTableError = '';
    dropTableBusy = false;
    dropTableOpen = true;
  }

  function closeDropTable(): void {
    if (dropTableBusy) return;
    dropTableOpen = false;
    dropTableError = '';
    dropTableTyped = '';
  }

  async function handleDropTableSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const active = schema;
    if (active === null || dropTableBusy) return;
    if (!confirmDropTable(active.name, dropTableTyped)) return;
    dropTableBusy = true;
    dropTableError = '';
    try {
      await api.dropTable(active.name);
      dropTableBusy = false;
      dropTableOpen = false;
      toast(`Table "${active.name}" dropped`, 'success');
      navigate('/tables');
    } catch (err) {
      dropTableBusy = false;
      dropTableError = errorMessage(err);
    }
  }

  function resetEditState(): void {
    schemaTables = null;
    schemaError = null;
    schemaLoading = true;
    refreshing = false;
    addColumnOpen = false;
    addColumnShowErrors = false;
    addColumnBusy = false;
    addColumnError = '';
    createIndexOpen = false;
    createIndexShowErrors = false;
    createIndexBusy = false;
    createIndexError = '';
    dropColumnTarget = null;
    dropColumnBusy = false;
    dropIndexTarget = null;
    dropIndexBusy = false;
    dropTableOpen = false;
    dropTableTyped = '';
    dropTableBusy = false;
    dropTableError = '';
  }

  // Reset state and load the schema when entering a route or switching table.
  let routeKey = '';
  $effect(() => {
    const edit = isEdit;
    const table = routeTable;
    const key = edit ? `edit:${table}` : 'create';
    if (key === routeKey) return;
    routeKey = key;
    untrack(() => {
      if (edit) {
        resetEditState();
        void loadSchema(true);
      } else {
        resetCreateState();
      }
    });
  });
</script>

<section class="screen schema-screen">
  <header class="screen-header">
    <div class="schema-heading">
      <a class="back-link" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
        <Icon name="arrowLeft" size={15} />
        Tables
      </a>
      {#if isEdit}
        <h1>{schema !== null ? schema.name : routeTable || 'Edit table'}</h1>
      {:else}
        <h1>New table</h1>
      {/if}
    </div>
    {#if isEdit}
      <div class="schema-header-actions">
        <button
          type="button"
          class="btn"
          onclick={() => loadSchema(schemaTables === null)}
          disabled={schemaLoading || refreshing}
          aria-label="Refresh schema"
        >
          {#if schemaLoading || refreshing}
            <Spinner size={14} label="Refreshing schema" />
          {:else}
            <Icon name="refresh" size={15} />
          {/if}
          Refresh
        </button>
      </div>
    {/if}
  </header>

  {#if !isEdit}
    <form class="schema-form" onsubmit={handleCreateSubmit} novalidate>
      {#if createError !== ''}
        <div class="form-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{createError}</span>
        </div>
      {/if}

      <section class="card">
        <div class="card-head">
          <h2>Table</h2>
        </div>
        <div class="field">
          <label class="label" for="create-table-name">Table name</label>
          <input
            id="create-table-name"
            class="input"
            type="text"
            value={tableName}
            disabled={creating}
            placeholder="my_table"
            autocomplete="off"
            spellcheck="false"
            aria-invalid={showCreateErrors && createErrors?.name ? 'true' : undefined}
            aria-describedby={showCreateErrors && createErrors?.name
              ? 'create-table-name-error'
              : undefined}
            oninput={(event) => (tableName = event.currentTarget.value)}
          />
          {#if showCreateErrors && createErrors?.name}
            <p class="error-text" id="create-table-name-error" role="alert">
              {createErrors.name}
            </p>
          {/if}
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>Columns</h2>
          </div>
          <button
            type="button"
            class="btn btn-sm"
            onclick={addCreateColumn}
            disabled={creating}
          >
            <Icon name="plus" size={15} />
            Add column
          </button>
        </div>

        {#if showCreateErrors && createErrors?.general}
          <div class="form-error schema-section-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{createErrors.general}</span>
          </div>
        {/if}

        {#if columnDrafts.length === 0}
          <p class="schema-empty muted">No columns yet.</p>
        {:else}
          <div class="schema-list">
            {#each columnDrafts as draft, index (index)}
              {@const colErrors = showCreateErrors ? (createErrors?.columns[index] ?? {}) : {}}
              <div class="schema-item">
                <div class="schema-item-head">
                  <h3>Column {index + 1}</h3>
                  <div class="schema-item-actions">
                    <button
                      type="button"
                      class="btn btn-icon btn-ghost"
                      onclick={() => moveCreateColumn(index, -1)}
                      disabled={creating || index === 0}
                      aria-label={`Move column ${index + 1} up`}
                      title="Move up"
                    >
                      <span aria-hidden="true">↑</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn-icon btn-ghost"
                      onclick={() => moveCreateColumn(index, 1)}
                      disabled={creating || index === columnDrafts.length - 1}
                      aria-label={`Move column ${index + 1} down`}
                      title="Move down"
                    >
                      <span aria-hidden="true">↓</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn-icon btn-ghost row-danger"
                      onclick={() => removeCreateColumn(index)}
                      disabled={creating}
                      aria-label={`Remove column ${index + 1}`}
                      title="Remove column"
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </div>
                </div>
                <SchemaColumnFields
                  draft={draft}
                  mode="create"
                  errors={colErrors}
                  disabled={creating}
                  idPrefix={`create-col-${index}`}
                  pkGroupName="create-pk"
                  onChange={(patch) => updateCreateColumn(index, patch)}
                />
              </div>
            {/each}
          </div>
        {/if}
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>Indexes</h2>
          </div>
          <button type="button" class="btn btn-sm" onclick={addCreateIndex} disabled={creating}>
            <Icon name="plus" size={15} />
            Add index
          </button>
        </div>

        {#if indexDrafts.length === 0}
          <p class="schema-empty muted">No indexes defined.</p>
        {:else}
          <div class="schema-list">
            {#each indexDrafts as draft, index (index)}
              {@const idxErrors = showCreateErrors ? (createErrors?.indexes[index] ?? {}) : {}}
              <div class="schema-item">
                <div class="schema-item-head">
                  <h3>Index {index + 1}</h3>
                  <div class="schema-item-actions">
                    <button
                      type="button"
                      class="btn btn-icon btn-ghost row-danger"
                      onclick={() => removeCreateIndex(index)}
                      disabled={creating}
                      aria-label={`Remove index ${index + 1}`}
                      title="Remove index"
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </div>
                </div>
                <SchemaIndexFields
                  draft={draft}
                  tableName={tableName}
                  columnNames={createColumnNames}
                  errors={idxErrors}
                  disabled={creating}
                  idPrefix={`create-idx-${index}`}
                  onChange={(patch) => updateCreateIndex(index, patch)}
                />
              </div>
            {/each}
          </div>
        {/if}
      </section>

      <div class="schema-form-actions">
        <a class="btn btn-ghost" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
          Cancel
        </a>
        <button type="submit" class="btn btn-primary" disabled={creating}>
          {#if creating}<Spinner size={14} label="Creating table" />{/if}
          Create table
        </button>
      </div>
    </form>
  {:else if schemaLoading && schemaTables === null}
    <div class="card loading-card" role="status" aria-live="polite">
      <Spinner size={26} label="Loading table schema" />
      <p class="muted">Loading table…</p>
    </div>
  {:else if schemaError !== null && schemaTables === null}
    <div class="card loading-card" role="alert">
      <div class="empty-icon"><Icon name="alert" size={26} /></div>
      <h2 class="empty-title">Could not load schema</h2>
      <p class="empty-description">{schemaError}</p>
      <div class="state-actions">
        <button type="button" class="btn btn-primary" onclick={() => loadSchema(true)}>
          <Icon name="refresh" size={15} />
          Retry
        </button>
        <a class="btn" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
          Back to tables
        </a>
      </div>
    </div>
  {:else if schema === null}
    <EmptyState title="Table not found." icon="alert">
      <a class="btn btn-primary" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
        Back to tables
      </a>
    </EmptyState>
  {:else}
    {#if schemaError !== null}
      <div class="form-error schema-inline-error" role="alert">
        <Icon name="alert" size={16} />
        <span class="schema-inline-error-text">{schemaError}</span>
        <button
          type="button"
          class="btn btn-sm"
          onclick={() => loadSchema(false)}
          disabled={refreshing}
        >
          Retry
        </button>
      </div>
    {/if}

    {#if systemTable}
      <div class="info-banner" role="note">
        <Icon name="lock" size={16} />
        <span>System table, schema disabled.</span>
      </div>
    {:else if readOnlyNotice}
      <div class="info-banner" role="note">
        <Icon name="lock" size={16} />
        <span>Read-only.</span>
      </div>
    {/if}

    <div class="schema-sections">
      <section class="card schema-card">
        <div class="card-head">
          <div>
            <h2>Columns</h2>
            <p class="hint">
              {schema.columns.length}
              {schema.columns.length === 1 ? 'column' : 'columns'}
              {#if schema.primaryKey.length > 0}
                · Primary key: {schema.primaryKey.join(', ')}
              {:else}
                · No primary key
              {/if}
            </p>
          </div>
          {#if canWrite}
            <button type="button" class="btn btn-sm btn-primary" onclick={openAddColumn}>
              <Icon name="plus" size={15} />
              Add column
            </button>
          {/if}
        </div>

        <div class="table-scroll">
          <table class="table schema-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Type</th>
                <th scope="col">Flags</th>
                <th scope="col">Default</th>
                {#if canDelete}
                  <th scope="col">Actions</th>
                {/if}
              </tr>
            </thead>
            <tbody>
              {#each schema.columns as column (column.name)}
                {@const flags = columnFlagLabels(column)}
                {@const dropReason = columnDropDisabledReason(schema, column)}
                <tr>
                  <td><code>{column.name}</code></td>
                  <td><span class="badge type-badge">{column.type || '-'}</span></td>
                  <td>
                    {#if flags.length === 0}
                      <span class="muted">-</span>
                    {:else}
                      <span class="flag-badges">
                        {#each flags as flag (flag)}
                          <span class="badge" title={flagTitle(flag)}>{flag}</span>
                        {/each}
                      </span>
                    {/if}
                  </td>
                  <td>
                    {#if column.default !== null && column.default !== undefined && column.default !== ''}
                      <code>{column.default}</code>
                    {:else}
                      <span class="muted">-</span>
                    {/if}
                  </td>
                  {#if canDelete}
                    <td class="actions-cell">
                      {#if dropReason !== null}
                        <span title={dropReason}>
                          <button
                            type="button"
                            class="btn btn-sm row-danger"
                            disabled
                            aria-label={`${dropReason} (${column.name})`}
                            title={dropReason}
                          >
                            <Icon name="trash" size={14} />
                            Drop
                          </button>
                        </span>
                      {:else}
                        <button
                          type="button"
                          class="btn btn-sm row-danger"
                          onclick={() => openDropColumn(column)}
                          disabled={dropColumnBusy}
                          aria-label={`Drop column ${column.name}`}
                          title={`Drop column ${column.name}`}
                        >
                          <Icon name="trash" size={14} />
                          Drop
                        </button>
                      {/if}
                    </td>
                  {/if}
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>

      <section class="card schema-card">
        <div class="card-head">
          <div>
            <h2>Indexes</h2>
            <p class="hint">
              {schema.indexes.length}
              {schema.indexes.length === 1 ? 'index' : 'indexes'}
            </p>
          </div>
          {#if canWrite}
            <button type="button" class="btn btn-sm btn-primary" onclick={openCreateIndex}>
              <Icon name="plus" size={15} />
              Create index
            </button>
          {/if}
        </div>

        {#if schema.indexes.length === 0}
          <p class="schema-empty muted">No indexes.</p>
        {:else}
          <div class="table-scroll">
            <table class="table schema-table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Columns</th>
                  <th scope="col">Type</th>
                  {#if canDelete}
                    <th scope="col">Actions</th>
                  {/if}
                </tr>
              </thead>
              <tbody>
                {#each schema.indexes as index (index.name)}
                  {@const autoIndex = isAutoIndex(index.name)}
                  <tr>
                    <td><code>{index.name}</code></td>
                    <td>{index.columns.join(', ')}</td>
                    <td><span class="badge">{indexLabel(index)}</span></td>
                    {#if canDelete}
                      <td class="actions-cell">
                        {#if autoIndex}
                          <span class="muted">internal</span>
                        {:else}
                          <button
                            type="button"
                            class="btn btn-sm row-danger"
                            onclick={() => openDropIndex(index)}
                            disabled={dropIndexBusy}
                            aria-label={`Drop index ${index.name}`}
                            title={`Drop index ${index.name}`}
                          >
                            <Icon name="trash" size={14} />
                            Drop
                          </button>
                        {/if}
                      </td>
                    {/if}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </section>

      {#if canDelete}
        <section class="card danger-card">
          <div class="card-head">
            <div>
              <h2>Danger zone</h2>
              <p class="hint">This cannot be undone.</p>
            </div>
            <button type="button" class="btn btn-danger" onclick={openDropTable}>
              <Icon name="trash" size={15} />
              Drop table
            </button>
          </div>
        </section>
      {/if}
    </div>

    <Modal
      open={addColumnOpen}
      title={`Add column: ${schema.name}`}
      onclose={closeAddColumn}
      width="560px"
    >
      <form class="form" onsubmit={handleAddColumnSubmit} novalidate>
        {#if addColumnError !== ''}
          <div class="form-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{addColumnError}</span>
          </div>
        {/if}
        <SchemaColumnFields
          draft={addColumnDraft}
          mode="addColumn"
          errors={addColumnShowErrors ? addColumnErrors : {}}
          disabled={addColumnBusy}
          idPrefix="add-column"
          onChange={updateAddColumnDraft}
        />
        <div class="modal-actions">
          <button
            type="button"
            class="btn btn-ghost"
            onclick={closeAddColumn}
            disabled={addColumnBusy}
          >
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={addColumnBusy}>
            {#if addColumnBusy}<Spinner size={14} label="Adding column" />{/if}
            Add column
          </button>
        </div>
      </form>
    </Modal>

    <Modal
      open={createIndexOpen}
      title={`Create index: ${schema.name}`}
      onclose={closeCreateIndex}
      width="560px"
    >
      <form class="form" onsubmit={handleCreateIndexSubmit} novalidate>
        {#if createIndexError !== ''}
          <div class="form-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{createIndexError}</span>
          </div>
        {/if}
        <SchemaIndexFields
          draft={indexDraft}
          tableName={schema.name}
          columnNames={schemaColumnNames}
          errors={createIndexShowErrors ? createIndexErrors : {}}
          disabled={createIndexBusy}
          idPrefix="create-index"
          onChange={updateIndexDraft}
        />
        <div class="modal-actions">
          <button
            type="button"
            class="btn btn-ghost"
            onclick={closeCreateIndex}
            disabled={createIndexBusy}
          >
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={createIndexBusy}>
            {#if createIndexBusy}<Spinner size={14} label="Creating index" />{/if}
            Create index
          </button>
        </div>
      </form>
    </Modal>

    {#if dropColumnTarget !== null}
      <ConfirmDialog
        open={true}
        title="Drop column"
        message={`Drop column "${dropColumnTarget.name}" from "${schema.name}"? All values in this column will be lost. This cannot be undone.`}
        confirmLabel="Drop column"
        busy={dropColumnBusy}
        onconfirm={() => void confirmDropColumn()}
        oncancel={cancelDropColumn}
      />
    {/if}

    {#if dropIndexTarget !== null}
      <ConfirmDialog
        open={true}
        title="Drop index"
        message={`Drop index "${dropIndexTarget.name}" from "${schema.name}"? This cannot be undone.`}
        confirmLabel="Drop index"
        busy={dropIndexBusy}
        onconfirm={() => void confirmDropIndex()}
        oncancel={cancelDropIndex}
      />
    {/if}

    <Modal
      open={dropTableOpen}
      title={`Drop table: ${schema.name}`}
      onclose={closeDropTable}
      width="480px"
    >
      <form class="form" onsubmit={handleDropTableSubmit} novalidate>
        {#if dropTableError !== ''}
          <div class="form-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{dropTableError}</span>
          </div>
        {/if}
        <p class="confirm-message">
          Dropping table "{schema.name}" permanently deletes the table, all its rows, columns, and
          indexes. This cannot be undone.
        </p>
        <div class="field">
          <label class="label" for="drop-table-confirm">
            Type <code>{schema.name}</code> to confirm
          </label>
          <input
            id="drop-table-confirm"
            class="input"
            type="text"
            value={dropTableTyped}
            disabled={dropTableBusy}
            autocomplete="off"
            spellcheck="false"
            placeholder={schema.name}
            oninput={(event) => (dropTableTyped = event.currentTarget.value)}
          />
        </div>
        <div class="modal-actions">
          <button
            type="button"
            class="btn btn-ghost"
            onclick={closeDropTable}
            disabled={dropTableBusy}
          >
            Cancel
          </button>
          <button
            type="submit"
            class="btn btn-danger"
            disabled={dropTableBusy || !dropTableConfirmOk}
          >
            {#if dropTableBusy}<Spinner size={14} label="Dropping table" />{/if}
            Drop table
          </button>
        </div>
      </form>
    </Modal>
  {/if}
</section>

<style>
  .schema-heading {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .back-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 2px;
    color: var(--muted);
    font-size: 12.5px;
    font-weight: 550;
    text-decoration: none;
    align-self: flex-start;
  }

  .back-link:hover {
    color: var(--text);
  }

  .back-link:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 2px;
    border-radius: 4px;
  }

  .schema-heading h1 {
    margin: 0;
    font-size: 22px;
    letter-spacing: -0.02em;
    overflow-wrap: anywhere;
  }

  .schema-header-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .info-banner {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 12px;
    margin-bottom: 14px;
    border: 1px solid var(--info-border);
    border-radius: var(--radius-sm);
    background: var(--info-soft);
    color: var(--text);
    font-size: 13px;
    line-height: 1.45;
  }

  .info-banner :global(svg) {
    flex-shrink: 0;
    margin-top: 1px;
  }

  .schema-form {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .schema-sections {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 12px;
  }

  .card-head h2 {
    margin: 0;
    font-size: 16px;
    letter-spacing: -0.01em;
  }

  .card-head .hint {
    margin: 3px 0 0;
  }

  .schema-section-error {
    margin-bottom: 12px;
  }

  .schema-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .schema-item {
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface-2);
  }

  .schema-item-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }

  .schema-item-head h3 {
    margin: 0;
    font-size: 12px;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
  }

  .schema-item-actions {
    display: flex;
    align-items: center;
    gap: 2px;
  }

  .schema-empty {
    margin: 0;
    padding: 16px;
    text-align: center;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-sm);
  }

  .schema-form-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }

  .loading-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    min-height: 200px;
    text-align: center;
  }

  .state-actions {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .schema-inline-error {
    align-items: center;
    margin-bottom: 14px;
  }

  .schema-inline-error-text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .table-scroll {
    overflow-x: auto;
  }

  .schema-table td {
    vertical-align: middle;
  }

  .type-badge {
    font-family: var(--font-mono);
    font-size: 10px;
    letter-spacing: 0.02em;
  }

  .flag-badges {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .actions-cell {
    text-align: right;
    white-space: nowrap;
  }

  .btn-sm {
    padding: 5px 9px;
    font-size: 12px;
  }

  .row-danger {
    color: var(--danger-text);
    border-color: var(--danger-border);
    background: transparent;
  }

  .row-danger:hover:not(:disabled) {
    background: var(--danger-soft);
    border-color: var(--danger-border);
  }

  .danger-card {
    border-color: var(--danger-border);
  }

  .danger-card h2 {
    color: var(--danger-text);
  }

  @media (max-width: 620px) {
    .card-head {
      flex-direction: column;
      align-items: stretch;
    }

    .card-head .btn {
      align-self: flex-start;
    }
  }
</style>
