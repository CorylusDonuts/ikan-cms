<script lang="ts">
  import { onMount } from 'svelte';
  import ConfirmDialog from '../components/ConfirmDialog.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import Spinner from '../components/Spinner.svelte';
  import RbacUserForm from './RbacUserForm.svelte';
  import { ApiError, api } from '../lib/api.ts';
  import type { UserInput } from '../lib/api.ts';
  import { canTable, canViewRoles, canViewUsers } from '../lib/capabilities.ts';
  import { errorMessage, formatDate } from '../lib/format.ts';
  import type { UserFormMode } from '../lib/rbac.ts';
  import { sessionStore } from '../lib/session.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { RolePermissions, UserRow } from '../../types.ts';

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
  // The users list GET requires read on `_cms_users`. Write/delete-only roles
  // see the no-access state instead of a broken list.
  const allowed = $derived(canViewUsers(perms));
  const canWrite = $derived(canTable(perms, '_cms_users', 'write'));
  // Creating a user needs the screen (read) plus write.
  const canCreate = $derived(allowed && canWrite);
  const canDelete = $derived(canTable(perms, '_cms_users', 'delete'));
  // Role select options come from the readable `_cms_roles` list. Without read,
  // the form falls back to a free-text role input.
  const canReadRoles = $derived(canViewRoles(perms));

  let users = $state.raw<UserRow[]>([]);
  let loading = $state(true);
  let refreshing = $state(false);
  let error = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let requestSeq = 0;

  let roleNames = $state<string[] | null>(null);
  let roleListError = $state<string | null>(null);

  let formTarget = $state.raw<{ mode: UserFormMode; user: UserRow | null } | null>(null);
  let deleteTarget = $state.raw<UserRow | null>(null);
  let deleteBusy = $state(false);

  async function loadUsers(initial: boolean): Promise<void> {
    const seq = ++requestSeq;
    error = null;
    if (initial) loading = true;
    else refreshing = true;
    try {
      const result = await api.listAllUsers();
      if (seq !== requestSeq) return;
      users = result.slice().sort((a, b) => a.username.localeCompare(b.username));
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

  async function loadRolesForSelect(): Promise<void> {
    if (!canReadRoles) {
      roleNames = null;
      roleListError = null;
      return;
    }
    try {
      const roles = await api.listAllRoles();
      roleNames = roles.map((role) => role.name);
      roleListError = null;
    } catch (err) {
      roleNames = null;
      roleListError = `Could not load roles (${errorMessage(err)}).`;
    }
  }

  onMount(() => {
    if (!allowed) return;
    void loadUsers(true);
    void loadRolesForSelect();
  });

  function refresh(): void {
    void loadUsers(users.length === 0);
  }

  function ensureRoles(): void {
    if (canReadRoles && roleNames === null) {
      void loadRolesForSelect();
    }
  }

  function openCreate(): void {
    actionError = null;
    ensureRoles();
    formTarget = { mode: 'create', user: null };
  }

  function openEdit(user: UserRow): void {
    actionError = null;
    ensureRoles();
    formTarget = { mode: 'edit', user };
  }

  function closeForm(): void {
    formTarget = null;
  }

  async function handleSaveUser(input: UserInput, mode: UserFormMode): Promise<void> {
    const target = formTarget;
    if (target === null) return;
    if (mode === 'create') {
      const created = await api.createUser({ ...input, username: input.username ?? '' });
      toast(`Created user "${created.username}"`, 'success');
    } else {
      const username = target.user !== null ? target.user.username : '';
      const updated = await api.updateUser(username, input);
      toast(`Saved user "${updated.username}"`, 'success');
    }
    formTarget = null;
    await loadUsers(false);
  }

  function openDelete(user: UserRow): void {
    actionError = null;
    deleteTarget = user;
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
      await api.deleteUser(target.username);
      toast(`Deleted user "${target.username}"`, 'success');
      deleteTarget = null;
      await loadUsers(false);
    } catch (err) {
      deleteTarget = null;
      const message = errorMessage(err);
      actionError = message;
      toast(message, 'error');
      if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
        await loadUsers(false);
      }
    } finally {
      deleteBusy = false;
    }
  }
</script>

<section class="screen">
  {#if !allowed}
    <header class="screen-header">
      <div>
        <h1>Users</h1>
      </div>
    </header>
    <EmptyState title="No access to users" description="Read access required." icon="lock" />
  {:else}
    <header class="screen-header">
      <div>
        <h1>Users</h1>
      </div>
      <div class="user-actions">
        <button
          type="button"
          class="btn"
          onclick={refresh}
          disabled={loading || refreshing}
          aria-label="Refresh users"
        >
          {#if refreshing}
            <Spinner size={14} label="Refreshing users" />
          {:else}
            <Icon name="refresh" size={15} />
          {/if}
          Refresh
        </button>
        {#if canCreate}
          <button type="button" class="btn btn-primary" onclick={openCreate}>
            <Icon name="plus" size={16} />
            New user
          </button>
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

    {#if loading && users.length === 0}
      <div class="card state-card" role="status" aria-live="polite">
        <Spinner size={26} label="Loading users" />
        <p class="muted">Loading users…</p>
      </div>
    {:else if error !== null && users.length === 0}
      <div class="card state-card" role="alert">
        <div class="empty-icon"><Icon name="alert" size={26} /></div>
        <h2 class="empty-title">Could not load users</h2>
        <p class="empty-description">{error}</p>
        <button type="button" class="btn btn-primary" onclick={() => loadUsers(true)}>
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

      {#if users.length === 0}
        <EmptyState title="No users yet." icon="users">
          {#if canCreate}
            <button type="button" class="btn btn-primary" onclick={openCreate}>
              <Icon name="plus" size={16} />
              New user
            </button>
          {/if}
        </EmptyState>
      {:else}
        <div class="card table-card">
          <div class="table-scroll">
            <table class="table">
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Created</th>
                  <th class="col-actions"><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {#each users as user (user.username)}
                  <tr>
                    <td>
                      <span class="username">{user.username}</span>
                    </td>
                    <td>
                      {#if user.email !== null && user.email !== ''}
                        <span class="email">{user.email}</span>
                      {:else}
                        <span class="muted">-</span>
                      {/if}
                    </td>
                    <td>
                      {#if user.role === ''}
                        <span class="badge">public (no role)</span>
                      {:else}
                        <code class="role-key">{user.role}</code>
                      {/if}
                    </td>
                    <td>{formatDate(user.createdAt)}</td>
                    <td class="col-actions">
                      <div class="row-actions">
                        {#if canWrite}
                          <button
                            type="button"
                            class="btn btn-sm"
                            onclick={() => openEdit(user)}
                            aria-label={`Edit user ${user.username}`}
                          >
                            <Icon name="edit" size={14} />
                            Edit
                          </button>
                        {/if}
                        {#if canDelete}
                          <button
                            type="button"
                            class="btn btn-sm btn-danger-ghost"
                            onclick={() => openDelete(user)}
                            aria-label={`Delete user ${user.username}`}
                          >
                            <Icon name="trash" size={14} />
                            Delete
                          </button>
                        {/if}
                        {#if !canWrite && !canDelete}
                          <span class="muted read-only-note">Read-only</span>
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

    {#if formTarget !== null}
      {#key formTarget.mode === 'edit' && formTarget.user !== null ? `edit:${formTarget.user.username}` : 'create'}
        <RbacUserForm
          mode={formTarget.mode}
          user={formTarget.user}
          roles={canReadRoles ? roleNames : null}
          roleListError={canReadRoles ? roleListError : null}
          onclose={closeForm}
          onsave={handleSaveUser}
        />
      {/key}
    {/if}

    {#if deleteTarget !== null}
      <ConfirmDialog
        open={true}
        title="Delete user"
        message={`Delete user "${deleteTarget.username}"? This cannot be undone.`}
        confirmLabel="Delete user"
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
  .user-actions {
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

  .username {
    font-weight: 650;
    overflow-wrap: anywhere;
  }

  .email {
    overflow-wrap: anywhere;
  }

  .role-key {
    font-size: 12.5px;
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

  .read-only-note {
    font-size: 12px;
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
