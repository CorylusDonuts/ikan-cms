<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { errorMessage } from '../lib/format.ts';

  let {
    open = true,
    title,
    label = 'Name',
    initialValue = '',
    placeholder = '',
    confirmLabel = 'Create',
    hint = '',
    validate = null,
    onsubmit,
    onclose,
  }: {
    open?: boolean;
    title: string;
    label?: string;
    initialValue?: string;
    placeholder?: string;
    confirmLabel?: string;
    hint?: string;
    validate?: ((value: string) => string | null) | null;
    onsubmit: (value: string) => Promise<void>;
    onclose: () => void;
  } = $props();

  let draft = $state(untrack(() => initialValue));
  let error = $state('');
  let busy = $state(false);

  function handleClose(): void {
    if (busy) return;
    onclose();
  }

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const value = draft.trim();
    const validation = validate !== null ? validate(value) : value === '' ? 'Name is required' : null;
    if (validation !== null) {
      error = validation;
      return;
    }
    error = '';
    busy = true;
    try {
      await onsubmit(value);
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

<Modal {open} {title} onclose={handleClose} width="420px">
  <form class="form" onsubmit={handleSubmit}>
    <div class="field">
      <label class="label" for="file-prompt-input">{label}</label>
      <input
        id="file-prompt-input"
        class="input"
        type="text"
        bind:value={draft}
        {placeholder}
        disabled={busy}
        autocomplete="off"
        spellcheck="false"
        data-autofocus="true"
      />
      {#if hint !== ''}
        <p class="hint">{hint}</p>
      {/if}
      {#if error !== ''}
        <p class="form-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{error}</span>
        </p>
      {/if}
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" disabled={busy} onclick={handleClose}>Cancel</button>
      <button type="submit" class="btn btn-primary" disabled={busy}>
        {#if busy}<Spinner size={14} />{/if}{confirmLabel}
      </button>
    </div>
  </form>
</Modal>

<style>
  .form-error {
    align-items: center;
  }
  p.form-error {
    margin: 0;
  }
</style>
