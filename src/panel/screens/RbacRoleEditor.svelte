<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { api } from '../lib/api.ts';
  import { errorMessage } from '../lib/format.ts';
  import {
    ALL_ACTIONS,
    addFolderRow,
    addTableRow,
    availableTableKeys,
    effectivePanelAccess,
    folderPrefixError,
    folderRowsFromPermissions,
    hasPermissionRow,
    isPublicRole,
    matrixToPermissions,
    removePermissionRow,
    roleDisplayName,
    roleNameError,
    tableKeyError,
    tableRowsFromPermissions,
    toggleRowAction,
  } from '../lib/rbac.ts';
  import type { PermissionRow, TablePermissionRow } from '../lib/rbac.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { Action, TableSchema } from '../../types.ts';

  let {
    roleName,
    canWrite,
    onDone,
    onCancel,
  }: {
    /** Decoded role name for edit (`''` is the public role), undefined for create. */
    roleName: string | undefined;
    canWrite: boolean;
    onDone: (savedName: string, created: boolean) => void;
    onCancel: () => void;
  } = $props();

  const editing = $derived(roleName !== undefined);
  const fixedName = $derived(roleName ?? '');
  const isPublic = $derived(editing && isPublicRole(fixedName));

  let loading = $state(untrack(() => editing));
  let loaded = $state(untrack(() => !editing));
  let loadError = $state<string | null>(null);
  let notFound = $state(false);
  let requestSeq = 0;

  let newName = $state('');
  let nameError = $state<string | null>(null);
  let panel = $state(false);

  let visibleTables = $state<string[]>([]);
  let schemaError = $state<string | null>(null);

  let tableRows = $state<TablePermissionRow[]>([]);
  let folderRows = $state<PermissionRow[]>([]);

  let addTableInput = $state('');
  let addTableError = $state<string | null>(null);
  let addFolderInput = $state('');
  let addFolderError = $state<string | null>(null);

  let formError = $state('');
  let pending = $state(false);

  const availableKeys = $derived(availableTableKeys(visibleTables, tableRows));

  async function loadSchema(): Promise<void> {
    schemaError = null;
    try {
      const schemas = await api.schema();
      visibleTables = schemas.map((schema) => schema.name);
    } catch (err) {
      schemaError = errorMessage(err);
    }
  }

  async function loadRole(): Promise<void> {
    const seq = ++requestSeq;
    loading = true;
    loaded = false;
    loadError = null;
    notFound = false;
    try {
      const [roles, schemas] = await Promise.all([
        api.listAllRoles(),
        api.schema().catch((err: unknown) => {
          if (seq === requestSeq) schemaError = errorMessage(err);
          return [] as TableSchema[];
        }),
      ]);
      if (seq !== requestSeq) return;
      visibleTables = schemas.map((schema) => schema.name);
      const found = roles.find((candidate) => candidate.name === fixedName) ?? null;
      if (found === null) {
        notFound = true;
        return;
      }
      panel = effectivePanelAccess(fixedName, found.panel);
      tableRows = tableRowsFromPermissions(found.tablePermissions, visibleTables);
      folderRows = folderRowsFromPermissions(found.folderPermissions);
      loaded = true;
    } catch (err) {
      if (seq !== requestSeq) return;
      loadError = errorMessage(err);
    } finally {
      if (seq === requestSeq) loading = false;
    }
  }

  onMount(() => {
    if (editing) {
      void loadRole();
    } else {
      loading = false;
      loaded = true;
      void loadSchema();
    }
  });

  function addTableByKey(rawKey: string): boolean {
    if (!canWrite) return false;
    const key = rawKey.trim();
    const error = tableKeyError(key);
    if (error !== null) {
      addTableError = error;
      return false;
    }
    if (hasPermissionRow(tableRows, key, { caseInsensitive: true })) {
      addTableError = `"${key}" is already listed.`;
      return false;
    }
    tableRows = addTableRow(tableRows, key, visibleTables);
    addTableError = null;
    return true;
  }

  function submitAddTable(): void {
    if (addTableByKey(addTableInput)) addTableInput = '';
  }

  function handleQuickAdd(event: Event): void {
    const select = event.currentTarget as HTMLSelectElement;
    const value = select.value;
    if (value === '') return;
    if (addTableByKey(value)) select.value = '';
  }

  function handleAddTableKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    submitAddTable();
  }

  function addFolderByPrefix(rawPrefix: string): boolean {
    if (!canWrite) return false;
    const prefix = rawPrefix.trim();
    const error = folderPrefixError(prefix);
    if (error !== null) {
      addFolderError = error;
      return false;
    }
    if (hasPermissionRow(folderRows, prefix)) {
      addFolderError = `"${prefix}" is already listed.`;
      return false;
    }
    folderRows = addFolderRow(folderRows, prefix);
    addFolderError = null;
    return true;
  }

  function submitAddFolder(): void {
    if (addFolderByPrefix(addFolderInput)) addFolderInput = '';
  }

  function handleAddFolderKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    submitAddFolder();
  }

  function toggleTable(key: string, action: Action): void {
    if (!canWrite || pending) return;
    tableRows = toggleRowAction(tableRows, key, action, { caseInsensitive: true });
  }

  function toggleFolder(prefix: string, action: Action): void {
    if (!canWrite || pending) return;
    folderRows = toggleRowAction(folderRows, prefix, action);
  }

  function removeTable(key: string): void {
    if (!canWrite || pending) return;
    tableRows = removePermissionRow(tableRows, key);
  }

  function removeFolder(prefix: string): void {
    if (!canWrite || pending) return;
    folderRows = removePermissionRow(folderRows, prefix);
  }

  async function handleSave(): Promise<void> {
    if (pending || !canWrite) return;
    formError = '';
    nameError = null;
    if (!editing) {
      const error = roleNameError(newName);
      if (error !== null) {
        nameError = error;
        return;
      }
    }
    const permissions = matrixToPermissions(tableRows, folderRows);
    const panelValue = effectivePanelAccess(editing ? fixedName : newName, panel);
    pending = true;
    try {
      if (editing) {
        await api.updateRole(fixedName, {
          panel: panelValue,
          tablePermissions: permissions.tables,
          folderPermissions: permissions.folders,
        });
        toast(`Saved role "${roleDisplayName(fixedName)}"`, 'success');
        onDone(fixedName, false);
      } else {
        const created = await api.createRole({
          name: newName,
          panel: panelValue,
          tablePermissions: permissions.tables,
          folderPermissions: permissions.folders,
        });
        toast(`Created role "${roleDisplayName(created.name)}"`, 'success');
        onDone(created.name, true);
      }
    } catch (err) {
      formError = errorMessage(err);
    } finally {
      pending = false;
    }
  }
</script>

<section class="screen">
  <header class="screen-header">
    <div>
      <h1>{editing ? roleDisplayName(fixedName) : 'New role'}</h1>
    </div>
    <div class="editor-actions">
      <button type="button" class="btn" onclick={onCancel} disabled={pending}>
        <Icon name="arrowLeft" size={15} />
        Back to roles
      </button>
    </div>
  </header>

  {#if loading}
    <div class="card state-card" role="status" aria-live="polite">
      <Spinner size={26} label="Loading role" />
      <p class="muted">Loading role…</p>
    </div>
  {:else if loadError !== null}
    <div class="card state-card" role="alert">
      <div class="empty-icon"><Icon name="alert" size={26} /></div>
      <h2 class="empty-title">Could not load role</h2>
      <p class="empty-description">{loadError}</p>
      <button type="button" class="btn btn-primary" onclick={() => void loadRole()}>
        <Icon name="refresh" size={15} />
        Retry
      </button>
    </div>
  {:else if notFound}
    <EmptyState title="Role not found." icon="shield">
      <button type="button" class="btn btn-primary" onclick={onCancel}>
        <Icon name="arrowLeft" size={15} />
        Back to roles
      </button>
    </EmptyState>
  {:else if loaded}
    {#if !canWrite}
      <div class="notice" role="note">
        <Icon name="lock" size={16} />
        <span>Read-only.</span>
      </div>
    {/if}

    <form
      class="editor-form"
      onsubmit={(event) => {
        event.preventDefault();
        void handleSave();
      }}
      novalidate
    >
      {#if formError !== ''}
        <div class="form-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{formError}</span>
        </div>
      {/if}

      <section class="card editor-section">
        <h2 class="section-title">Role</h2>
        {#if editing}
          <div class="field">
            <span class="label">Name</span>
            <div class="role-name-display">
              {#if isPublic}
                <span class="role-name">{roleDisplayName(fixedName)}</span>
                <span class="badge badge-public">public</span>
              {:else}
                <code class="role-key">{fixedName}</code>
              {/if}
            </div>
          </div>
        {:else}
          <label class="field">
            <span class="label">Role name</span>
            <input
              class="input"
              type="text"
              bind:value={newName}
              oninput={() => {
                if (nameError !== null) nameError = null;
              }}
              disabled={!canWrite || pending}
              placeholder="e.g. editor"
              autocomplete="off"
              data-autofocus
            />
            <span class="hint">1–64 characters: letters, digits, "_", ".", or "-".</span>
            {#if nameError !== null}
              <span class="error-text">{nameError}</span>
            {/if}
          </label>
        {/if}

        <label class="checkbox-field">
          <input
            type="checkbox"
            checked={panel}
            onchange={(event) => {
              panel = (event.currentTarget as HTMLInputElement).checked;
            }}
            disabled={!canWrite || isPublic || pending}
          />
          <span>Panel access</span>
        </label>
        <p class="hint">
          {isPublic ? 'Public role cannot access the panel.' : 'Allow panel sign in.'}
        </p>
      </section>

      <section class="card editor-section">
        <h2 class="section-title">Table permissions</h2>

        {#if tableRows.length === 0}
          <p class="muted empty-note">No permissions.</p>
        {:else}
          <div class="matrix-scroll">
            <table class="table matrix">
              <thead>
                <tr>
                  <th>Table</th>
                  <th class="col-action">Read</th>
                  <th class="col-action">Write</th>
                  <th class="col-action">Delete</th>
                  <th class="col-action"><span class="sr-only">Remove</span></th>
                </tr>
              </thead>
              <tbody>
                {#each tableRows as row (row.key)}
                  <tr>
                    <td>
                      <div class="key-cell">
                        <code class="key-code">{row.key}</code>
                        {#if row.wildcard}
                          <span class="badge">* wildcard</span>
                        {/if}
                        {#if row.explicitDeny}
                          <span class="badge badge-deny">denied</span>
                        {/if}
                        {#if !row.wildcard && !row.inSchema}
                          <span class="badge" title="Not visible to your role">not visible</span>
                        {/if}
                      </div>
                    </td>
                    {#each ALL_ACTIONS as action (action)}
                      <td class="col-action">
                        <input
                          type="checkbox"
                          checked={row.actions.includes(action)}
                          onchange={() => toggleTable(row.key, action)}
                          disabled={!canWrite || pending}
                          aria-label={`${action} on table ${row.key}`}
                        />
                      </td>
                    {/each}
                    <td class="col-action">
                      {#if canWrite}
                        <button
                          type="button"
                          class="btn btn-ghost btn-icon btn-sm"
                          aria-label={`Remove table ${row.key}`}
                          title="Remove row"
                          onclick={() => removeTable(row.key)}
                          disabled={pending}
                        >
                          <Icon name="trash" size={15} />
                        </button>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}

        {#if canWrite}
          <div class="add-controls">
            {#if availableKeys.length > 0}
              <select class="input add-select" aria-label="Add a visible table" onchange={handleQuickAdd}>
                <option value="">Add table…</option>
                {#each availableKeys as key (key)}
                  <option value={key}>{key === '*' ? 'All tables' : key}</option>
                {/each}
              </select>
            {/if}
            <input
              class="input add-input"
              type="text"
              placeholder="Table name or *"
              aria-label="Table name"
              bind:value={addTableInput}
              onkeydown={handleAddTableKeydown}
              disabled={pending}
              autocomplete="off"
            />
            <button type="button" class="btn btn-sm" onclick={submitAddTable} disabled={pending}>
              <Icon name="plus" size={14} />
              Add table
            </button>
          </div>
          {#if addTableError !== null}
            <p class="error-text">{addTableError}</p>
          {/if}
        {/if}
        {#if schemaError !== null}
          <p class="hint">Could not load schema ({schemaError}).</p>
        {/if}
      </section>

      <section class="card editor-section">
        <h2 class="section-title">Folder permissions</h2>

        {#if folderRows.length === 0}
          <p class="muted empty-note">No permissions.</p>
        {:else}
          <div class="matrix-scroll">
            <table class="table matrix">
              <thead>
                <tr>
                  <th>Prefix</th>
                  <th class="col-action">Read</th>
                  <th class="col-action">Write</th>
                  <th class="col-action">Delete</th>
                  <th class="col-action"><span class="sr-only">Remove</span></th>
                </tr>
              </thead>
              <tbody>
                {#each folderRows as row (row.key)}
                  <tr>
                    <td>
                      <div class="key-cell">
                        <code class="key-code">{row.key}</code>
                        {#if row.wildcard}
                          <span class="badge">* wildcard</span>
                        {/if}
                        {#if row.explicitDeny}
                          <span class="badge badge-deny">denied</span>
                        {/if}
                      </div>
                    </td>
                    {#each ALL_ACTIONS as action (action)}
                      <td class="col-action">
                        <input
                          type="checkbox"
                          checked={row.actions.includes(action)}
                          onchange={() => toggleFolder(row.key, action)}
                          disabled={!canWrite || pending}
                          aria-label={`${action} on folder prefix ${row.key}`}
                        />
                      </td>
                    {/each}
                    <td class="col-action">
                      {#if canWrite}
                        <button
                          type="button"
                          class="btn btn-ghost btn-icon btn-sm"
                          aria-label={`Remove folder prefix ${row.key}`}
                          title="Remove prefix"
                          onclick={() => removeFolder(row.key)}
                          disabled={pending}
                        >
                          <Icon name="trash" size={15} />
                        </button>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}

        {#if canWrite}
          <div class="add-controls">
            <input
              class="input add-input"
              type="text"
              placeholder="Folder prefix"
              aria-label="Folder prefix"
              bind:value={addFolderInput}
              onkeydown={handleAddFolderKeydown}
              disabled={pending}
              autocomplete="off"
            />
            <button type="button" class="btn btn-sm" onclick={submitAddFolder} disabled={pending}>
              <Icon name="plus" size={14} />
              Add prefix
            </button>
          </div>
          {#if addFolderError !== null}
            <p class="error-text">{addFolderError}</p>
          {/if}
        {/if}
      </section>

      {#if canWrite}
        <div class="editor-footer">
          <button type="button" class="btn" onclick={onCancel} disabled={pending}>Cancel</button>
          <button type="submit" class="btn btn-primary" disabled={pending}>
            {#if pending}<Spinner size={14} label="Saving role" />{/if}
            {editing ? 'Save role' : 'Create role'}
          </button>
        </div>
      {/if}
    </form>
  {/if}
</section>

<style>
  .editor-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .notice {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 10px 12px;
    margin-bottom: 14px;
    border: 1px solid var(--info-border);
    border-radius: var(--radius-sm);
    background: var(--info-soft);
    color: var(--text);
    font-size: 13px;
    line-height: 1.45;
  }

  .notice :global(svg) {
    flex-shrink: 0;
    margin-top: 2px;
    color: var(--primary-text);
  }

  .state-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    min-height: 200px;
    text-align: center;
  }

  .editor-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .editor-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .section-title {
    margin: 0;
    font-size: 16px;
    letter-spacing: -0.01em;
  }

  .role-name-display {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 11px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }

  .role-name {
    font-weight: 650;
    overflow-wrap: anywhere;
  }

  .role-key {
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }

  .checkbox-field {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-weight: 550;
    cursor: pointer;
  }

  .checkbox-field input {
    width: 16px;
    height: 16px;
    accent-color: var(--primary);
    cursor: pointer;
  }

  .checkbox-field input:disabled {
    cursor: not-allowed;
  }

  .empty-note {
    margin: 0;
    padding: 12px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-sm);
    font-size: 13px;
  }

  .matrix-scroll {
    overflow-x: auto;
  }

  .matrix th,
  .matrix td {
    vertical-align: middle;
  }

  .col-action {
    width: 68px;
    text-align: center;
  }

  .matrix input[type='checkbox'] {
    width: 16px;
    height: 16px;
    accent-color: var(--primary);
    cursor: pointer;
  }

  .matrix input[type='checkbox']:disabled {
    cursor: not-allowed;
  }

  .key-cell {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .key-code {
    font-family: var(--font-mono);
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }

  .badge-public {
    color: var(--primary-text);
    background: var(--primary-soft);
    border-color: var(--info-border);
  }

  .badge-deny {
    color: var(--danger-text);
    background: var(--danger-soft);
    border-color: var(--danger-border);
  }

  .add-controls {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .add-select {
    width: auto;
    max-width: 240px;
  }

  .add-input {
    flex: 1;
    min-width: 200px;
    width: auto;
  }

  .btn-sm {
    padding: 6px 10px;
    font-size: 12.5px;
  }

  .editor-footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    flex-wrap: wrap;
  }
</style>
