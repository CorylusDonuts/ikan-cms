<script lang="ts">
  import { indexAutoName } from '../lib/schema-editor.ts';
  import type { IndexDraft, IndexFieldErrors } from '../lib/schema-editor.ts';

  let {
    draft,
    tableName,
    columnNames = [],
    errors = {},
    disabled = false,
    idPrefix,
    onChange,
  }: {
    draft: IndexDraft;
    tableName: string;
    columnNames?: string[];
    errors?: IndexFieldErrors;
    disabled?: boolean;
    idPrefix: string;
    onChange: (patch: Partial<IndexDraft>) => void;
  } = $props();

  const autoName = $derived(indexAutoName(tableName, draft.columns));

  const options = $derived.by((): Array<{ name: string; missing: boolean }> => {
    const list = columnNames.map((name) => ({ name, missing: false }));
    const known = new Set(columnNames.map((name) => name.toLowerCase()));
    for (const selected of draft.columns) {
      if (typeof selected !== 'string' || selected === '') continue;
      if (known.has(selected.toLowerCase())) continue;
      known.add(selected.toLowerCase());
      list.push({ name: selected, missing: true });
    }
    return list;
  });

  function isSelected(name: string): boolean {
    const lower = name.toLowerCase();
    return draft.columns.some((col) => typeof col === 'string' && col.toLowerCase() === lower);
  }

  function toggleColumn(name: string, checked: boolean): void {
    const lower = name.toLowerCase();
    const remaining = draft.columns.filter(
      (col) => typeof col === 'string' && col.toLowerCase() !== lower,
    );
    onChange({ columns: checked ? [...remaining, name] : remaining });
  }
</script>

<div class="schema-index-fields">
  <div class="field">
    <label class="label" for={`${idPrefix}-name`}>
      Index name <span class="muted">(optional)</span>
    </label>
    <input
      id={`${idPrefix}-name`}
      class="input"
      type="text"
      value={draft.name}
      {disabled}
      placeholder={`Auto: ${autoName}`}
      autocomplete="off"
      spellcheck="false"
      aria-invalid={errors.name ? 'true' : undefined}
      aria-describedby={errors.name ? `${idPrefix}-name-error` : undefined}
      oninput={(event) => onChange({ name: event.currentTarget.value })}
    />
    {#if errors.name}
      <p class="error-text" id={`${idPrefix}-name-error`} role="alert">{errors.name}</p>
    {/if}
  </div>

  <div class="field">
    <span class="label" id={`${idPrefix}-columns-label`}>Columns</span>
    <div
      class="column-options"
      role="group"
      aria-labelledby={`${idPrefix}-columns-label`}
      aria-describedby={errors.columns ? `${idPrefix}-columns-error` : undefined}
    >
      {#if options.length === 0}
        <span class="muted">No columns.</span>
      {:else}
        {#each options as option, index (index)}
          <label
            class="column-check"
            class:column-missing={option.missing}
            for={`${idPrefix}-col-${index}`}
          >
            <input
              id={`${idPrefix}-col-${index}`}
              type="checkbox"
              checked={isSelected(option.name)}
              {disabled}
              onchange={(event) => toggleColumn(option.name, event.currentTarget.checked)}
            />
            <code>{option.name}</code>
            {#if option.missing}
              <span class="badge badge-warn">missing</span>
            {/if}
          </label>
        {/each}
      {/if}
    </div>
    {#if errors.columns}
      <p class="error-text" id={`${idPrefix}-columns-error`} role="alert">{errors.columns}</p>
    {/if}
  </div>

  <label class="check" for={`${idPrefix}-unique`}>
    <input
      id={`${idPrefix}-unique`}
      type="checkbox"
      checked={draft.unique}
      {disabled}
      onchange={(event) => onChange({ unique: event.currentTarget.checked })}
    />
    <span>UNIQUE</span>
  </label>
</div>

<style>
  .schema-index-fields {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .column-options {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 14px;
    padding: 9px 11px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }

  .column-check {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    cursor: pointer;
  }

  .column-check input {
    margin: 0;
    accent-color: var(--primary);
  }

  .column-missing {
    color: var(--danger-text);
  }

  .badge-warn {
    color: var(--danger-text);
    background: var(--danger-soft);
    border-color: var(--danger-border);
  }

  .check {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    align-self: flex-start;
    font-size: 13px;
    color: var(--text);
    cursor: pointer;
  }

  .check input {
    margin: 0;
    accent-color: var(--primary);
  }
</style>
