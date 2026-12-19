<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { errorMessage } from '../lib/format.ts';
  import { buildUserInput, initialUserForm, roleSelectOptions } from '../lib/rbac.ts';
  import type { UserFormErrors, UserFormMode, UserFormState } from '../lib/rbac.ts';
  import type { UserInput } from '../lib/api.ts';
  import type { UserRow } from '../../types.ts';

  let {
    mode,
    user = null,
    roles = null,
    roleListError = null,
    onclose,
    onsave,
  }: {
    mode: UserFormMode;
    user?: UserRow | null;
    /** Role names for the select. Null falls back to a free-text role input. */
    roles?: string[] | null;
    roleListError?: string | null;
    onclose: () => void;
    onsave: (input: UserInput, mode: UserFormMode) => Promise<void>;
  } = $props();

  const editing = $derived(mode === 'edit');
  const title = $derived(
    editing ? `Edit user${user !== null ? `: ${user.username}` : ''}` : 'New user',
  );

  let form = $state<UserFormState>(untrack(() => initialUserForm(mode, user)));
  let errors = $state<UserFormErrors>({});
  let formError = $state('');
  let pending = $state(false);

  const options = $derived(roles !== null ? roleSelectOptions(roles, form.role) : []);

  function clearFieldError(field: keyof UserFormState): void {
    if (!(field in errors)) return;
    const next = { ...errors };
    delete next[field];
    errors = next;
  }

  function handleClose(): void {
    if (pending) return;
    onclose();
  }

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (pending) return;
    formError = '';
    const result = buildUserInput(form, mode);
    if (!result.ok) {
      errors = result.errors;
      return;
    }
    errors = {};
    pending = true;
    try {
      await onsave(result.input, mode);
    } catch (err) {
      formError = errorMessage(err);
    } finally {
      pending = false;
    }
  }
</script>

<Modal open={true} {title} onclose={handleClose} width="480px">
  <form class="form" onsubmit={handleSubmit} novalidate>
    {#if formError !== ''}
      <div class="form-error" role="alert">
        <Icon name="alert" size={16} />
        <span>{formError}</span>
      </div>
    {/if}

    {#if editing}
      <label class="field">
        <span class="label">Username</span>
        <input class="input" type="text" value={form.username} disabled />
      </label>
    {:else}
      <label class="field">
        <span class="label">Username</span>
        <input
          class="input"
          type="text"
          bind:value={form.username}
          oninput={() => clearFieldError('username')}
          disabled={pending}
          autocomplete="off"
          data-autofocus
        />
        <span class="hint">1–64 characters: letters, digits, "_", ".", or "-".</span>
        {#if errors.username}
          <span class="error-text">{errors.username}</span>
        {/if}
      </label>
    {/if}

    <label class="field">
      <span class="label">Email</span>
      <input
        class="input"
        type="email"
        bind:value={form.email}
        oninput={() => clearFieldError('email')}
        disabled={pending}
        placeholder="Optional"
        autocomplete="off"
      />
      {#if editing}
        <span class="hint">Leave blank to clear.</span>
      {/if}
      {#if errors.email}
        <span class="error-text">{errors.email}</span>
      {/if}
    </label>

    <label class="field">
      <span class="label">Role</span>
      {#if roles !== null}
        <select class="input" bind:value={form.role} disabled={pending}>
          {#each options as option (option.value)}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
      {:else}
        <input
          class="input"
          type="text"
          bind:value={form.role}
          disabled={pending}
          placeholder="Role name"
          autocomplete="off"
        />
        {#if roleListError !== null}
          <span class="hint">{roleListError}</span>
        {/if}
      {/if}
    </label>

    <label class="field">
      <span class="label">{editing ? 'New password (optional)' : 'Password'}</span>
      <input
        class="input"
        type="password"
        bind:value={form.password}
        oninput={() => clearFieldError('password')}
        disabled={pending}
        autocomplete="new-password"
      />
      <span class="hint">
        {editing ? 'Leave blank to keep current password.' : '8+ characters.'}
      </span>
      {#if errors.password}
        <span class="error-text">{errors.password}</span>
      {/if}
    </label>

    <label class="field">
      <span class="label">Confirm password</span>
      <input
        class="input"
        type="password"
        bind:value={form.confirmPassword}
        oninput={() => clearFieldError('confirmPassword')}
        disabled={pending}
        autocomplete="new-password"
      />
      {#if errors.confirmPassword}
        <span class="error-text">{errors.confirmPassword}</span>
      {/if}
    </label>

    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick={handleClose} disabled={pending}>
        Cancel
      </button>
      <button type="submit" class="btn btn-primary" disabled={pending}>
        {#if pending}<Spinner size={14} label="Saving user" />{/if}
        {editing ? 'Save user' : 'Create user'}
      </button>
    </div>
  </form>
</Modal>
