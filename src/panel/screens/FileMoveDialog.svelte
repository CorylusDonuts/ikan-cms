<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { errorMessage } from '../lib/format.ts';

  type Suggestion = { label: string; path: string };

  let {
    open = true,
    title = 'Move',
    summary = '',
    initialValue = '',
    suggestions = [],
    hint = '',
    confirmLabel = 'Move',
    validate,
    onsubmit,
    onclose,
  }: {
    open?: boolean;
    title?: string;
    summary?: string;
    initialValue?: string;
    suggestions?: Suggestion[];
    hint?: string;
    confirmLabel?: string;
    validate: (value: string) => string | null;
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

  function pickSuggestion(path: string): void {
    if (busy) return;
    draft = path;
    error = '';
  }

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const validation = validate(draft);
    if (validation !== null) {
      error = validation;
      return;
    }
    error = '';
    busy = true;
    try {
      await onsubmit(draft);
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

<Modal {open} {title} onclose={handleClose} width="480px">
  <form class="form" onsubmit={handleSubmit}>
    {#if summary !== ''}
      <p class="move-summary">{summary}</p>
    {/if}
    <div class="field">
      <label class="label" for="file-move-input">Folder path</label>
      <input
        id="file-move-input"
        class="input"
        type="text"
        bind:value={draft}
        placeholder="docs/archive/"
        disabled={busy}
        autocomplete="off"
        spellcheck="false"
        data-autofocus="true"
      />
      {#if suggestions.length > 0}
        <div class="suggestions" aria-label="Quick destinations">
          {#each suggestions as suggestion (suggestion.path)}
            <button
              type="button"
              class="chip"
              disabled={busy}
              onclick={() => pickSuggestion(suggestion.path)}
            >
              <Icon name="folder" size={13} />
              {suggestion.label}
            </button>
          {/each}
        </div>
      {/if}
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
        {#if busy}<Spinner size={14} />{/if}<Icon name="move" size={15} />{confirmLabel}
      </button>
    </div>
  </form>
</Modal>

<style>
  .move-summary {
    margin: 0;
    font-size: 13.5px;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .suggestions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 9px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .chip:hover:not(:disabled) {
    border-color: var(--border-strong);
    background: var(--primary-soft);
    color: var(--primary-text);
  }

  .chip:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }

  p.form-error {
    margin: 0;
    align-items: center;
  }
</style>
