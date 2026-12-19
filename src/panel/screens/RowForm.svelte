<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { ApiError, api } from '../lib/api.ts';
  import { errorMessage } from '../lib/format.ts';
  import {
    buildRowPayload,
    hasRowChanges,
    rowFormFields,
    rowFormNotes,
    rowFormState,
    rowPkValue,
  } from '../lib/rows.ts';
  import type { RowFieldState, RowFormField, RowFormMode, RowFormState } from '../lib/rows.ts';
  import type { Row, TableSchema } from '../../types.ts';

  let {
    schema,
    mode,
    row = null,
    onClose,
    onSaved,
  }: {
    schema: TableSchema;
    mode: RowFormMode;
    row?: Row | null;
    onClose: () => void;
    onSaved: (saved: Row) => void;
  } = $props();

  let formState = $state<RowFormState>(
    untrack(() => rowFormState(schema, mode, mode === 'edit' ? row : null)),
  );
  let errors = $state<Record<string, string>>({});
  let formError = $state('');
  let pending = $state(false);

  const fields = $derived(rowFormFields(schema, mode));
  const notes = $derived(rowFormNotes(schema, mode));
  const hasChanges = $derived(mode === 'edit' ? hasRowChanges(schema, formState) : true);
  const title = $derived(
    mode === 'create' ? `Add row: ${schema.name}` : `Edit row: ${schema.name}`,
  );

  function fieldState(field: RowFormField): RowFieldState {
    return formState[field.name] ?? { value: '', dirty: false };
  }

  function clearError(name: string): void {
    if (!(name in errors)) return;
    const next = { ...errors };
    delete next[name];
    errors = next;
  }

  function setValue(field: RowFormField, value: string): void {
    const current = fieldState(field);
    formState = {
      ...formState,
      [field.name]: { ...current, value, dirty: true },
    };
    clearError(field.name);
  }

  function fieldPlaceholder(field: RowFormField): string {
    if (field.inputType === 'password') {
      return mode === 'create' ? 'Min 8 characters' : 'Optional';
    }
    if (field.hasDefault && mode === 'create') return 'Default';
    if (field.nullable) return 'Optional';
    return '';
  }

  function inputDisabled(field: RowFormField): boolean {
    if (pending) return true;
    return field.kind === 'blob' || field.readOnly;
  }

  function handleClose(): void {
    if (pending) return;
    onClose();
  }

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (pending) return;
    formError = '';
    const result = buildRowPayload(schema, mode, formState);
    if (!result.ok) {
      errors = result.errors;
      return;
    }
    if (mode === 'edit' && !result.changed) {
      errors = {};
      formError = 'No changes to save.';
      return;
    }
    errors = {};
    pending = true;
    try {
      let saved: Row;
      if (mode === 'create') {
        saved = await api.createItem(schema.name, result.values);
      } else {
        const pk = rowPkValue(schema, row ?? {});
        if (pk === undefined) {
          pending = false;
          formError = 'Cannot update this row: it has no primary key value.';
          return;
        }
        saved = await api.updateItem(schema.name, pk, result.values);
      }
      pending = false;
      onSaved(saved);
    } catch (err) {
      pending = false;
      if (err instanceof ApiError) {
        if (err.message !== '') formError = err.message;
        else if (err.status === 403) formError = 'Permission denied.';
        else if (err.status === 409) formError = 'Conflict: a row with this key already exists.';
        else if (err.status === 404) formError = 'The row was not found.';
        else formError = `Request failed (${err.status}).`;
      } else {
        formError = errorMessage(err);
      }
    }
  }
</script>

<Modal open {title} onclose={handleClose} width="580px">
  <form class="form row-form" onsubmit={handleSubmit} novalidate>
    {#if formError !== ''}
      <div class="form-error" role="alert">
        <Icon name="alert" size={16} />
        <span>{formError}</span>
      </div>
    {/if}

    {#if notes.length > 0}
      <ul class="form-notes">
        {#each notes as note (note)}
          <li>{note}</li>
        {/each}
      </ul>
    {/if}

    {#if fields.length === 0}
      <p class="muted">No editable columns.</p>
    {/if}

    {#each fields as field, index (field.name)}
      {@const st = fieldState(field)}
      {@const err = errors[field.name] ?? ''}
      {@const id = `row-field-${index}`}
      {@const hintId = `${id}-hint`}
      {@const errorId = `${id}-error`}
      {@const hasError = err !== ''}
      <div class="field row-field">
        <div class="field-head">
          <label class="label" for={id}>{field.label}</label>
          <span class="field-meta">
            {#if field.column.pk || field.readOnly}
              <span class="badge pk-badge" title="Primary key">
                <Icon name="key" size={11} />
                PK
              </span>
            {/if}
            <span class="badge type-badge">{field.column.type}</span>
            {#if field.required}
              <span class="req-mark" title="Required" aria-label="Required">*</span>
            {/if}
          </span>
        </div>

        {#if field.kind === 'blob'}
          <input
            {id}
            class="input"
            type="text"
            value="BLOB"
            disabled
            aria-describedby={field.hint !== null ? hintId : undefined}
          />
          {#if field.hint !== null}
            <p class="hint" id={hintId}>{field.hint}</p>
          {/if}
        {:else if field.kind === 'pk'}
          <input
            {id}
            class="input"
            type="text"
            value={st.value}
            disabled
            aria-describedby={field.hint !== null ? hintId : undefined}
          />
          {#if field.hint !== null}
            <p class="hint" id={hintId}>{field.hint}</p>
          {/if}
        {:else}
          {#if field.kind === 'integer'}
            <input
              {id}
              class="input"
              type="number"
              step="1"
              inputmode="numeric"
              value={st.value}
              disabled={inputDisabled(field)}
              placeholder={fieldPlaceholder(field)}
              aria-invalid={hasError ? 'true' : undefined}
              aria-describedby={hasError ? errorId : field.hasDefault ? hintId : undefined}
              oninput={(event) => setValue(field, event.currentTarget.value)}
            />
          {:else if field.kind === 'real'}
            <input
              {id}
              class="input"
              type="number"
              step="any"
              inputmode="decimal"
              value={st.value}
              disabled={inputDisabled(field)}
              placeholder={fieldPlaceholder(field)}
              aria-invalid={hasError ? 'true' : undefined}
              aria-describedby={hasError ? errorId : field.hasDefault ? hintId : undefined}
              oninput={(event) => setValue(field, event.currentTarget.value)}
            />
          {:else if field.inputType === 'password'}
            <input
              {id}
              class="input"
              type="password"
              autocomplete="new-password"
              value={st.value}
              disabled={inputDisabled(field)}
              placeholder={fieldPlaceholder(field)}
              aria-invalid={hasError ? 'true' : undefined}
              aria-describedby={hasError ? errorId : hintId}
              oninput={(event) => setValue(field, event.currentTarget.value)}
            />
          {:else}
            <input
              {id}
              class="input"
              type="text"
              inputmode={field.kind === 'numeric' ? 'decimal' : undefined}
              value={st.value}
              disabled={inputDisabled(field)}
              placeholder={fieldPlaceholder(field)}
              aria-invalid={hasError ? 'true' : undefined}
              aria-describedby={hasError ? errorId : field.hasDefault || field.hint !== null ? hintId : undefined}
              oninput={(event) => setValue(field, event.currentTarget.value)}
            />
          {/if}

          {#if hasError}
            <p class="error-text" id={errorId} role="alert">{err}</p>
          {/if}

          {#if field.hint !== null}
            <p class="hint" id={hintId}>{field.hint}</p>
          {:else if field.hasDefault && field.defaultText !== null}
            <p class="hint" id={hintId}>Default: <code>{field.defaultText}</code></p>
          {/if}
        {/if}
      </div>
    {/each}

    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick={handleClose} disabled={pending}>
        Cancel
      </button>
      <button
        type="submit"
        class="btn btn-primary"
        disabled={pending || (mode === 'edit' && !hasChanges)}
        title={mode === 'edit' && !hasChanges ? 'No changes to save' : undefined}
      >
        {#if pending}<Spinner size={14} label="Saving row" />{/if}
        {mode === 'create' ? 'Create row' : 'Save changes'}
      </button>
    </div>
  </form>
</Modal>

<style>
  .row-form {
    gap: 12px;
  }

  .form-notes {
    margin: 0;
    padding: 8px 10px 8px 26px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 12px;
  }

  .row-field {
    gap: 5px;
  }

  .field-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .field-meta {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
  }

  .pk-badge {
    color: var(--primary-text);
    background: var(--primary-soft);
    border-color: var(--info-border);
  }

  .type-badge {
    font-family: var(--font-mono);
    font-size: 10px;
    letter-spacing: 0.02em;
  }

  .req-mark {
    color: var(--danger-text);
    font-weight: 700;
    font-size: 14px;
    line-height: 1;
  }

  .modal-actions {
    align-items: center;
  }
</style>
