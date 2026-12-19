<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import {
    FILTER_OP_LABELS,
    FILTER_ROW_OPS,
    buildFilterExpression,
    columnAffinity,
    findColumn,
    isNullFilterOp,
    newFilterRow,
  } from '../lib/query.ts';
  import type { FilterJoin, FilterRow, FilterRowOp } from '../lib/query.ts';
  import type { TableSchema } from '../../types.ts';

  let {
    open = true,
    schema,
    initialFilter = '',
    onapply,
    onclear,
    onclose,
  }: {
    open?: boolean;
    schema: TableSchema;
    initialFilter?: string;
    onapply: (filter: string) => void;
    onclear: () => void;
    onclose: () => void;
  } = $props();

  let mode = $state<'builder' | 'raw'>(
    untrack(() => (initialFilter.trim() !== '' ? 'raw' : 'builder')),
  );
  let rows = $state<FilterRow[]>(untrack(() => [newFilterRow(schema)]));
  let join = $state<FilterJoin>('&&');
  let rawText = $state<string>(untrack(() => initialFilter));

  const built = $derived(buildFilterExpression(rows, join, schema));
  const errorIndex = $derived(built.ok ? -1 : built.index);

  // While in builder mode the raw textarea mirrors the generated expression,
  // so switching to raw mode starts from the built filter (still editable).
  $effect(() => {
    if (mode === 'builder' && built.ok) {
      rawText = built.expression;
    }
  });

  function setMode(next: 'builder' | 'raw'): void {
    mode = next;
  }

  function addRow(): void {
    rows = [...rows, newFilterRow(schema)];
  }

  function removeRow(index: number): void {
    rows = rows.filter((_, i) => i !== index);
  }

  function updateRow(index: number, patch: Partial<FilterRow>): void {
    rows = rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
  }

  function rowIsBlob(row: FilterRow): boolean {
    const column = findColumn(schema, row.column);
    return column !== null && columnAffinity(column.type) === 'BLOB';
  }

  function valueDisabled(row: FilterRow): boolean {
    return isNullFilterOp(row.op) || rowIsBlob(row);
  }

  function rowHint(row: FilterRow): string {
    if (isNullFilterOp(row.op)) return '';
    if (rowIsBlob(row)) return 'BLOB columns: null checks only.';
    const column = findColumn(schema, row.column);
    if (column === null) return '';
    return row.op === '~' ? `${column.type}, contains` : column.type;
  }

  function handleRawInput(event: Event): void {
    rawText = (event.currentTarget as HTMLTextAreaElement).value;
  }

  function apply(): void {
    if (mode === 'builder') {
      if (!built.ok) return;
      onapply(built.expression);
    } else {
      onapply(rawText.trim());
    }
  }
</script>

<Modal {open} title="Filter" {onclose} width="720px">
  <div class="filter-builder">
    <div class="mode-tabs" role="group" aria-label="Filter editing mode">
      <button
        type="button"
        class="mode-tab"
        class:active={mode === 'builder'}
        aria-pressed={mode === 'builder'}
        onclick={() => setMode('builder')}
      >
        <Icon name="edit" size={14} />
        Builder
      </button>
      <button
        type="button"
        class="mode-tab"
        class:active={mode === 'raw'}
        aria-pressed={mode === 'raw'}
        onclick={() => setMode('raw')}
      >
        <Icon name="table" size={14} />
        Raw expression
      </button>
    </div>

    {#if mode === 'builder'}
      <div class="builder-rows">
        {#if rows.length === 0}
          <p class="muted no-rows">No conditions.</p>
        {:else}
          {#each rows as row, index (index)}
            <div
              class="filter-row"
              class:has-error={!built.ok && errorIndex === index}
              role="group"
              aria-label={`Filter condition ${index + 1}`}
            >
              <div class="filter-row-main">
                <label class="sr-only" for={`filter-col-${index}`}>Column</label>
                <select
                  id={`filter-col-${index}`}
                  class="input filter-col"
                  value={row.column}
                  onchange={(event) => updateRow(index, { column: event.currentTarget.value })}
                >
                  {#if schema.columns.length === 0}
                    <option value="">No columns</option>
                  {/if}
                  {#each schema.columns as column (column.name)}
                    <option value={column.name}>
                      {column.name}{column.generated ? ' (generated)' : ''} · {column.type}
                    </option>
                  {/each}
                </select>

                <label class="sr-only" for={`filter-op-${index}`}>Operator</label>
                <select
                  id={`filter-op-${index}`}
                  class="input filter-op"
                  value={row.op}
                  onchange={(event) =>
                    updateRow(index, { op: event.currentTarget.value as FilterRowOp })}
                >
                  {#each FILTER_ROW_OPS as op (op)}
                    <option value={op}>{FILTER_OP_LABELS[op]}</option>
                  {/each}
                </select>

                <label class="sr-only" for={`filter-val-${index}`}>Value</label>
                <input
                  id={`filter-val-${index}`}
                  class="input filter-value"
                  type="text"
                  value={row.value}
                  disabled={valueDisabled(row)}
                  placeholder={isNullFilterOp(row.op)
                    ? ''
                    : row.op === '~'
                      ? 'contains'
                      : 'value'}
                  aria-invalid={!built.ok && errorIndex === index ? 'true' : undefined}
                  oninput={(event) => updateRow(index, { value: event.currentTarget.value })}
                />

                <button
                  type="button"
                  class="btn btn-ghost btn-icon remove-row"
                  aria-label={`Remove condition ${index + 1}`}
                  title="Remove condition"
                  onclick={() => removeRow(index)}
                >
                  <Icon name="trash" size={15} />
                </button>
              </div>
              {#if rowHint(row) !== ''}
                <p class="hint row-hint">{rowHint(row)}</p>
              {/if}
            </div>
          {/each}
        {/if}
      </div>

      <div class="builder-controls">
        <button type="button" class="btn btn-sm" onclick={addRow}>
          <Icon name="plus" size={15} />
          Add condition
        </button>
        <label class="join-label" for="filter-join">
          <span class="label">Match</span>
          <select
            id="filter-join"
            class="input join-select"
            value={join}
            onchange={(event) => (join = event.currentTarget.value as FilterJoin)}
          >
            <option value="&&">all</option>
            <option value="||">any</option>
          </select>
        </label>
      </div>

      {#if built.ok}
        <div class="preview-box">
          <div class="preview-label">Preview</div>
          <code class="preview-code">{built.expression === '' ? 'No filter' : built.expression}</code>
        </div>
      {:else}
        <div class="form-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{built.error}</span>
        </div>
      {/if}
    {:else}
      <label class="field" for="filter-raw">
        <span class="label">Raw expression</span>
        <textarea
          id="filter-raw"
          class="input raw-textarea"
          rows="5"
          spellcheck="false"
          placeholder="status == 'published' && views > 10"
          value={rawText}
          oninput={handleRawInput}
        ></textarea>
      </label>
    {/if}

    <div class="modal-actions filter-actions">
      <button type="button" class="btn btn-ghost" onclick={onclear}>Clear filter</button>
      <span class="actions-spacer"></span>
      <button type="button" class="btn" onclick={onclose}>Cancel</button>
      <button
        type="button"
        class="btn btn-primary"
        onclick={apply}
        disabled={mode === 'builder' && !built.ok}
      >
        Apply filter
      </button>
    </div>
  </div>
</Modal>

<style>
  .filter-builder {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }

  .mode-tabs {
    display: inline-flex;
    align-self: flex-start;
    gap: 4px;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface-2);
  }

  .mode-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .mode-tab:hover {
    color: var(--text);
  }

  .mode-tab.active {
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow-sm);
  }

  .mode-tab:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }

  .builder-rows {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .no-rows {
    margin: 0;
    padding: 14px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-sm);
    text-align: center;
  }

  .filter-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .filter-row.has-error {
    border-color: var(--danger-border);
    background: var(--danger-soft);
  }

  .filter-row-main {
    display: grid;
    grid-template-columns: minmax(110px, 1.15fr) minmax(120px, 1fr) minmax(90px, 1fr) auto;
    gap: 6px;
    align-items: center;
  }

  .filter-col,
  .filter-op,
  .filter-value {
    width: 100%;
    min-width: 0;
    padding: 7px 8px;
    font-size: 13px;
  }

  .row-hint {
    padding-left: 2px;
  }

  .builder-controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .join-label {
    display: flex;
    align-items: center;
    gap: 7px;
  }

  .join-select {
    width: auto;
    padding: 7px 8px;
    font-size: 13px;
  }

  .preview-box {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }

  .preview-label {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }

  .preview-code {
    font-size: 12.5px;
    color: var(--text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .raw-textarea {
    font-family: var(--font-mono);
    font-size: 12.5px;
    resize: vertical;
  }

  .filter-actions {
    align-items: center;
    flex-wrap: wrap;
  }

  .actions-spacer {
    flex: 1;
  }

  .btn-sm {
    padding: 6px 10px;
    font-size: 12.5px;
  }

  @media (max-width: 620px) {
    .filter-row-main {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
    }

    .filter-value {
      grid-column: 1 / -1;
      grid-row: 2;
    }

    .remove-row {
      grid-column: 3;
      grid-row: 1;
    }
  }
</style>
