<script lang="ts">
  import ConfirmDialog from '../components/ConfirmDialog.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import Spinner from '../components/Spinner.svelte';
  import RbacRoleEditor from './RbacRoleEditor.svelte';
  import { ApiError, api } from '../lib/api.ts';
  import { basePath, panelUrl } from '../lib/base.ts';
  import { canTable, canViewRoles } from '../lib/capabilities.ts';
  import { errorMessage } from '../lib/format.ts';
  import {
    NEW_ROLE_ROUTE,
    decodeRoleParam,
    isPublicRole,
    permissionSummary,
    roleDeleteAllowed,
    roleDisplayName,
    roleRoutePath,
  } from '../lib/rbac.ts';
  import { handleLinkClick, navigate } from '../lib/router.svelte.ts';
  import { sessionStore } from '../lib/session.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { RolePermissions, RoleRow } from '../../types.ts';

  let {
    params = {},
    query = {},
  }: {
    params?: Record<string, string>;
    query?: Record<string, string>;
  } = $props();

  const EMPTY_PERMS: RolePermissions = { tables: {}, folders: {} };

  const session = $derived(sessionStore.session);
  const perms = $derived(session !== null ? session.permissions : EMPTY_PERMS);
  // The roles list/editor GET requires read on `_cms_roles`. Write/delete-only
  // roles see the no-access state instead of a broken list.
  const allowed = $derived(canViewRoles(perms));
  const canWrite = $derived(canTable(perms, '_cms_roles', 'write'));
  // Creating a role needs the screen (read) plus write.
  const canCreate = $derived(allowed && canWrite);
  const canDelete = $derived(canTable(perms, '_cms_roles', 'delete'));
  const base = basePath();

  const roleParam = $derived(params.name);
  const editorRoleName = $derived(
    roleParam !== undefined ? decodeRoleParam(roleParam) : undefined,
  );
  const creating = $derived(roleParam === undefined && query.new === '1');
  const editorMode = $derived(roleParam !== undefined || creating);
  const editorKey = $derived(roleParam !== undefined ? `role:${roleParam}` : 'new');

  let roles = $state.raw<RoleRow[]>([]);
  let loading = $state(true);
  let refreshing = $state(false);
  let error = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let loadedOnce = false;
  let requestSeq = 0;

  let deleteTarget = $state.raw<RoleRow | null>(null);
  let deleteBusy = $state(false);

  async function loadRoles(initial: boolean): Promise<void> {
    const seq = ++requestSeq;
    error = null;
    if (initial) loading = true;
    else refreshing = true;
    try {
      const result = await api.listAllRoles();
      if (seq !== requestSeq) return;
      roles = result.slice().sort((a, b) => a.name.localeCompare(b.name));
      loadedOnce = true;
    } catch (err) {
      if (seq !== requestSeq) return;
      error = errorMessage(err);
    } finally {
      if (seq === requestSeq) {
        loading = false;
        refreshing = false;
      }
    }
  }

  // Load the list whenever we enter list mode (initial mount or back from an editor).
  $effect(() => {
    if (editorMode) return;
    if (!allowed) return;
    void loadRoles(!loadedOnce);
  });

  function refresh(): void {
    void loadRoles(roles.length === 0);
  }

  function openDelete(role: RoleRow): void {
    actionError = null;
    deleteTarget = role;
  }

  function closeDelete(): void {
    if (deleteBusy) return;
    deleteTarget = null;
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteTarget;
    if (target === null || deleteBusy) return;
    deleteBusy = true;
    actionError = null;
    try {
      await api.deleteRole(target.name);
      toast(`Deleted role "${roleDisplayName(target.name)}"`, 'success');
      deleteTarget = null;
      await loadRoles(false);
    } catch (err) {
      deleteTarget = null;
      const message = errorMessage(err);
      actionError = message;
      toast(message, 'error');
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        await loadRoles(false);
      }
    } finally {
      deleteBusy = false;
    }
  }

  function handleDone(savedName: string, created: boolean): void {
    if (created) navigate(roleRoutePath(savedName));
    else navigate('/rbac/roles');
  }

  function handleCancel(): void {
    navigate('/rbac/roles');
  }
</script>

<section class="screen">
  {#if !allowed}
    <header class="screen-header">
      <div>
        <h1>Roles</h1>
      </div>
    </header>
    <EmptyState title="No access to roles" description="Read access required." icon="lock" />
  {:else if editorMode}
    {#key editorKey}
      <RbacRoleEditor
        roleName={editorRoleName}
        {canWrite}
        onDone={handleDone}
        onCancel={handleCancel}
      />
    {/key}
  {:else}
    <header class="screen-header">
      <div>
        <h1>Roles</h1>
      </div>
      <div class="role-actions">
        <button
          type="button"
          class="btn"
          onclick={refresh}
          disabled={loading || refreshing}
          aria-label="Refresh roles"
        >
          {#if refreshing}
            <Spinner size={14} label="Refreshing roles" />
          {:else}
            <Icon name="refresh" size={15} />
          {/if}
          Refresh
        </button>
        {#if canCreate}
          <a
            class="btn btn-primary"
            href={panelUrl(base, NEW_ROLE_ROUTE)}
            onclick={handleLinkClick}
          >
            <Icon name="plus" size={16} />
            New role
          </a>
        {/if}
      </div>
    </header>

    {#if actionError !== null}
      <div class="form-error list-error" role="alert">
        <Icon name="alert" size={16} />
        <span class="list-error-text">{actionError}</span>
        <button type="button" class="btn btn-sm" onclick={() => (actionError = null)}>Dismiss</button>
      </div>
    {/if}

    {#if loading && roles.length === 0}
      <div class="card state-card" role="status" aria-live="polite">
        <Spinner size={26} label="Loading roles" />
        <p class="muted">Loading roles…</p>
      </div>
    {:else if error !== null && roles.length === 0}
      <div class="card state-card" role="alert">
        <div class="empty-icon"><Icon name="alert" size={26} /></div>
        <h2 class="empty-title">Could not load roles</h2>
        <p class="empty-description">{error}</p>
        <button type="button" class="btn btn-primary" onclick={() => loadRoles(true)}>
          <Icon name="refresh" size={15} />
          Retry
        </button>
      </div>
    {:else}
      {#if error !== null}
        <div class="form-error list-error" role="alert">
          <Icon name="alert" size={16} />
          <span class="list-error-text">{error}</span>
          <button type="button" class="btn btn-sm" onclick={refresh}>Retry</button>
        </div>
      {/if}

      {#if roles.length === 0}
        <EmptyState title="No roles yet." icon="shield">
          {#if canCreate}
            <a
              class="btn btn-primary"
              href={panelUrl(base, NEW_ROLE_ROUTE)}
              onclick={handleLinkClick}
            >
              <Icon name="plus" size={16} />
              New role
            </a>
          {/if}
        </EmptyState>
      {:else}
        <div class="card table-card">
          <div class="table-scroll">
            <table class="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Panel access</th>
                  <th>Permissions</th>
                  <th class="col-actions"><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {#each roles as role (role.name)}
                  {@const summary = permissionSummary({
                    tables: role.tablePermissions,
                    folders: role.folderPermissions,
                  })}
                  <tr>
                    <td>
                      <div class="role-name-cell">
                        <span class="role-name">{roleDisplayName(role.name)}</span>
                        {#if isPublicRole(role.name)}
                          <span class="badge badge-public">public</span>
                        {/if}
                      </div>
                      {#if !isPublicRole(role.name)}
                        <code class="role-key">{role.name}</code>
                      {/if}
                    </td>
                    <td>
                      {#if role.panel}
                        <span class="badge badge-panel">panel</span>
                      {:else}
                        <span class="badge">no panel</span>
                      {/if}
                    </td>
                    <td>
                      <div class="perm-summary">
                        {#if summary.wildcardTables}
                          <span class="badge badge-star">* tables</span>
                        {/if}
                        {#if summary.wildcardFolders}
                          <span class="badge badge-star">* folders</span>
                        {/if}
                        <span class="summary-text">{summary.text}</span>
                      </div>
                    </td>
                    <td class="col-actions">
                      <div class="row-actions">
                        <a
                          class="btn btn-sm"
                          href={panelUrl(base, roleRoutePath(role.name))}
                          onclick={handleLinkClick}
                        >
                          <Icon name="edit" size={14} />
                          {canWrite ? 'Edit' : 'View'}
                        </a>
                        {#if canDelete && roleDeleteAllowed(role)}
                          <button
                            type="button"
                            class="btn btn-sm btn-danger-ghost"
                            onclick={() => openDelete(role)}
                            aria-label={`Delete role ${roleDisplayName(role.name)}`}
                          >
                            <Icon name="trash" size={14} />
                            Delete
                          </button>
                        {/if}
                      </div>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      {/if}
    {/if}

    {#if deleteTarget !== null}
      <ConfirmDialog
        open={true}
        title="Delete role"
        message={`Delete role "${roleDisplayName(deleteTarget.name)}"? This cannot be undone.`}
        confirmLabel="Delete role"
        busy={deleteBusy}
        onconfirm={() => {
          void confirmDelete();
        }}
        oncancel={closeDelete}
      />
    {/if}
  {/if}
</section>

<style>
  .role-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .list-error {
    align-items: center;
    margin-bottom: 14px;
  }

  .list-error-text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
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

  .table-card {
    padding: 0;
    overflow: hidden;
  }

  .table-scroll {
    overflow-x: auto;
  }

  .role-name-cell {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .role-name {
    font-weight: 650;
    overflow-wrap: anywhere;
  }

  .role-key {
    display: inline-block;
    margin-top: 2px;
    font-size: 12px;
    color: var(--muted);
    overflow-wrap: anywhere;
  }

  .col-actions {
    text-align: right;
    white-space: nowrap;
  }

  .row-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    flex-wrap: wrap;
  }

  .perm-summary {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    font-size: 12.5px;
    color: var(--muted);
  }

  .summary-text {
    overflow-wrap: anywhere;
  }

  .badge-public {
    color: var(--primary-text);
    background: var(--primary-soft);
    border-color: var(--info-border);
  }

  .badge-panel {
    color: var(--success-text);
    background: var(--success-soft);
    border-color: var(--success-border);
  }

  .badge-star {
    color: var(--primary-text);
    background: var(--primary-soft);
    border-color: var(--info-border);
    font-family: var(--font-mono);
  }

  .btn-sm {
    padding: 6px 10px;
    font-size: 12.5px;
  }

  .btn.btn-danger-ghost {
    color: var(--danger-text);
    border-color: var(--danger-border);
  }

  .btn.btn-danger-ghost:hover:not(:disabled) {
    background: var(--danger-soft);
    border-color: var(--danger-border);
  }
</style>
