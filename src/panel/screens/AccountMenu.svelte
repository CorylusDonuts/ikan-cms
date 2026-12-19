<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { ApiError } from '../lib/api.ts';
  import { errorMessage } from '../lib/format.ts';
  import { changePassword, logout } from '../lib/session.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { SessionInfo } from '../../types.ts';

  let { session }: { session: SessionInfo } = $props();

  let open = $state(false);
  let rootEl = $state<HTMLDivElement | undefined>(undefined);
  let showPassword = $state(false);

  let current = $state('');
  let next = $state('');
  let confirm = $state('');
  let formError = $state('');
  let fieldErrors = $state<{ current?: string; next?: string; confirm?: string }>({});
  let pending = $state(false);

  const roleLabel = $derived(session.role === '' ? 'public' : session.role);

  function toggleMenu() {
    open = !open;
  }

  function handleWindowClick(event: MouseEvent) {
    if (!open) return;
    const target = event.target;
    if (target instanceof Node && rootEl !== undefined && rootEl.contains(target)) return;
    open = false;
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && open) open = false;
  }

  function resetForm() {
    current = '';
    next = '';
    confirm = '';
    formError = '';
    fieldErrors = {};
  }

  function openPasswordDialog() {
    open = false;
    resetForm();
    showPassword = true;
  }

  function closePasswordDialog() {
    if (pending) return;
    showPassword = false;
    resetForm();
  }

  async function handlePasswordSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (pending) return;
    const errors: { current?: string; next?: string; confirm?: string } = {};
    if (current === '') errors.current = 'Enter your current password.';
    if (next.length < 8) errors.next = 'New password must be at least 8 characters.';
    if (confirm !== next) errors.confirm = 'Passwords do not match.';
    fieldErrors = errors;
    formError = '';
    if (Object.keys(errors).length > 0) return;

    pending = true;
    try {
      await changePassword(current, next);
      showPassword = false;
      resetForm();
      toast('Password changed. Sign in again.', 'success');
      await logout();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        formError = 'Current password is incorrect.';
      } else if (err instanceof ApiError && err.status === 400) {
        formError = err.message !== '' ? err.message : 'New password is not valid.';
      } else {
        formError = errorMessage(err);
      }
    } finally {
      pending = false;
    }
  }

  async function handleLogout() {
    open = false;
    await logout();
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

<div class="account" bind:this={rootEl}>
  <button
    type="button"
    class="user-chip"
    aria-haspopup="menu"
    aria-expanded={open}
    onclick={toggleMenu}
  >
    <span class="user-avatar" aria-hidden="true">{session.username.slice(0, 1).toUpperCase()}</span>
    <span class="user-meta">
      <span class="user-name">{session.username}</span>
      <span class="user-role">{roleLabel}</span>
    </span>
    <Icon name="chevronDown" size={15} />
  </button>

  {#if open}
    <div class="menu" role="menu" aria-label="Account menu">
      <div class="menu-header">
        <span>Signed in as <strong>{session.username}</strong></span>
        <span class="menu-sub">Role: {roleLabel}</span>
      </div>
      <button type="button" class="menu-item" role="menuitem" onclick={openPasswordDialog}>
        <Icon name="key" size={16} />
        Change password
      </button>
      <button type="button" class="menu-item menu-item-danger" role="menuitem" onclick={handleLogout}>
        <Icon name="logout" size={16} />
        Logout
      </button>
    </div>
  {/if}
</div>

<Modal open={showPassword} title="Change password" onclose={closePasswordDialog}>
  <form class="form" onsubmit={handlePasswordSubmit} novalidate>
    {#if formError !== ''}
      <div class="form-error" role="alert">
        <Icon name="alert" size={16} />
        <span>{formError}</span>
      </div>
    {/if}

    <label class="field">
      <span class="label">Current password</span>
      <input
        class="input"
        type="password"
        autocomplete="current-password"
        bind:value={current}
        disabled={pending}
        data-autofocus
      />
      {#if fieldErrors.current}
        <span class="error-text">{fieldErrors.current}</span>
      {/if}
    </label>

    <label class="field">
      <span class="label">New password</span>
      <input
        class="input"
        type="password"
        autocomplete="new-password"
        bind:value={next}
        disabled={pending}
      />
      <span class="hint">8+ characters.</span>
      {#if fieldErrors.next}
        <span class="error-text">{fieldErrors.next}</span>
      {/if}
    </label>

    <label class="field">
      <span class="label">Confirm new password</span>
      <input
        class="input"
        type="password"
        autocomplete="new-password"
        bind:value={confirm}
        disabled={pending}
      />
      {#if fieldErrors.confirm}
        <span class="error-text">{fieldErrors.confirm}</span>
      {/if}
    </label>

    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick={closePasswordDialog} disabled={pending}>
        Cancel
      </button>
      <button type="submit" class="btn btn-primary" disabled={pending}>
        {#if pending}<Spinner size={14} />{/if}
        Change password
      </button>
    </div>
  </form>
</Modal>
