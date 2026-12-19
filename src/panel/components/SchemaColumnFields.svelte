<script lang="ts">
  import {
    COLLATE_OPTIONS,
    COLUMN_TYPES,
    DEFAULT_MODE_OPTIONS,
  } from '../lib/schema-editor.ts';
  import type {
    CollateOption,
    ColumnDraft,
    ColumnFieldErrors,
    DefaultMode,
  } from '../lib/schema-editor.ts';

  let {
    draft,
    mode = 'create',
    errors = {},
    disabled = false,
    idPrefix,
    pkGroupName = 'schema-pk',
    onChange,
  }: {
    draft: ColumnDraft;
    mode?: 'create' | 'addColumn';
    errors?: ColumnFieldErrors;
    disabled?: boolean;
    idPrefix: string;
    pkGroupName?: string;
    onChange: (patch: Partial<ColumnDraft>) => void;
  } = $props();

  const isInteger = $derived(draft.type.trim().toUpperCase() === 'INTEGER');
  const canAutoIncrement = $derived(draft.primaryKey && isInteger);
  const autoIncrementTitle = $derived(
    !draft.primaryKey
      ? 'Requires PRIMARY KEY'
      : !isInteger
        ? 'Requires INTEGER type'
        : 'Auto-increment primary key',
  );

  function setDefaultMode(event: Event): void {
    const value = (event.currentTarget as HTMLSelectElement).value as DefaultMode;
    onChange({ defaultMode: value });
  }

  function setBooleanDefault(event: Event): void {
    onChange({ defaultBool: (event.currentTarget as HTMLSelectElement).value === 'true' });
  }

  function setCollate(event: Event): void {
    onChange({ collate: (event.currentTarget as HTMLSelectElement).value as CollateOption });
  }
</script>

<div class="schema-column-fields">
  <div class="field-row">
    <div class="field">
      <label class="label" for={`${idPrefix}-name`}>Name</label>
      <input
        id={`${idPrefix}-name`}
        class="input"
        type="text"
        value={draft.name}
        {disabled}
        placeholder="column_name"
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
      <label class="label" for={`${idPrefix}-type`}>Type</label>
      <select
        id={`${idPrefix}-type`}
        class="input"
        value={draft.type}
        {disabled}
        aria-invalid={errors.type ? 'true' : undefined}
        aria-describedby={errors.type ? `${idPrefix}-type-error` : undefined}
        onchange={(event) => onChange({ type: event.currentTarget.value })}
      >
        {#each COLUMN_TYPES as type (type)}
          <option value={type}>{type}</option>
        {/each}
      </select>
      {#if errors.type}
        <p class="error-text" id={`${idPrefix}-type-error`} role="alert">{errors.type}</p>
      {/if}
    </div>
  </div>

  <div class="flag-grid" role="group" aria-label="Column flags">
    {#if mode === 'create'}
      <label class="check" for={`${idPrefix}-pk`}>
        <input
          id={`${idPrefix}-pk`}
          type="radio"
          name={pkGroupName}
          checked={draft.primaryKey}
          {disabled}
          onclick={(event) => {
            if (draft.primaryKey && !disabled) {
              event.preventDefault();
              onChange({ primaryKey: false });
            }
          }}
          onchange={(event) => {
            if (event.currentTarget.checked) onChange({ primaryKey: true });
          }}
        />
        <span>Primary key</span>
      </label>

      <label
        class="check"
        class:check-disabled={disabled || !canAutoIncrement}
        for={`${idPrefix}-ai`}
        title={autoIncrementTitle}
      >
        <input
          id={`${idPrefix}-ai`}
          type="checkbox"
          checked={draft.autoIncrement && canAutoIncrement}
          disabled={disabled || !canAutoIncrement}
          title={autoIncrementTitle}
          onchange={(event) => onChange({ autoIncrement: event.currentTarget.checked })}
        />
        <span>Auto-increment</span>
      </label>
    {/if}

    <label class="check" for={`${idPrefix}-nn`}>
      <input
        id={`${idPrefix}-nn`}
        type="checkbox"
        checked={draft.notNull}
        {disabled}
        onchange={(event) => onChange({ notNull: event.currentTarget.checked })}
      />
      <span>NOT NULL</span>
    </label>

    {#if mode === 'create'}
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
    {/if}
  </div>

  {#if errors.primaryKey}
    <p class="error-text" role="alert">{errors.primaryKey}</p>
  {/if}
  {#if errors.autoIncrement}
    <p class="error-text" role="alert">{errors.autoIncrement}</p>
  {/if}
  {#if errors.unique}
    <p class="error-text" role="alert">{errors.unique}</p>
  {/if}

  <div class="field-row">
    <div class="field">
      <label class="label" for={`${idPrefix}-default-mode`}>Default</label>
      <select
        id={`${idPrefix}-default-mode`}
        class="input"
        value={draft.defaultMode}
        {disabled}
        aria-invalid={errors.default ? 'true' : undefined}
        aria-describedby={errors.default ? `${idPrefix}-default-error` : undefined}
        onchange={setDefaultMode}
      >
        {#each DEFAULT_MODE_OPTIONS as option (option.value)}
          <option value={option.value}>{option.label}</option>
        {/each}
      </select>
    </div>

    <div class="field">
      <label class="label" for={`${idPrefix}-collate`}>Collate</label>
      <select
        id={`${idPrefix}-collate`}
        class="input"
        value={draft.collate}
        {disabled}
        aria-invalid={errors.collate ? 'true' : undefined}
        aria-describedby={errors.collate ? `${idPrefix}-collate-error` : undefined}
        onchange={setCollate}
      >
        {#each COLLATE_OPTIONS as option (option.value)}
          <option value={option.value}>{option.label}</option>
        {/each}
      </select>
      {#if errors.collate}
        <p class="error-text" id={`${idPrefix}-collate-error`} role="alert">{errors.collate}</p>
      {/if}
    </div>
  </div>

  {#if draft.defaultMode === 'number'}
    <div class="field">
      <label class="label" for={`${idPrefix}-default-number`}>Default number</label>
      <input
        id={`${idPrefix}-default-number`}
        class="input"
        type="number"
        step="any"
        value={draft.defaultNumber}
        {disabled}
        placeholder="0"
        aria-invalid={errors.default ? 'true' : undefined}
        aria-describedby={errors.default ? `${idPrefix}-default-error` : undefined}
        oninput={(event) => onChange({ defaultNumber: event.currentTarget.value })}
      />
    </div>
  {:else if draft.defaultMode === 'text'}
    <div class="field">
      <label class="label" for={`${idPrefix}-default-text`}>Default text</label>
      <input
        id={`${idPrefix}-default-text`}
        class="input"
        type="text"
        value={draft.defaultText}
        {disabled}
        placeholder="empty string"
        aria-invalid={errors.default ? 'true' : undefined}
        aria-describedby={errors.default ? `${idPrefix}-default-error` : undefined}
        oninput={(event) => onChange({ defaultText: event.currentTarget.value })}
      />
    </div>
  {:else if draft.defaultMode === 'boolean'}
    <div class="field">
      <label class="label" for={`${idPrefix}-default-boolean`}>Default boolean</label>
      <select
        id={`${idPrefix}-default-boolean`}
        class="input"
        value={draft.defaultBool ? 'true' : 'false'}
        {disabled}
        aria-invalid={errors.default ? 'true' : undefined}
        aria-describedby={errors.default ? `${idPrefix}-default-error` : undefined}
        onchange={setBooleanDefault}
      >
        <option value="false">0 (false)</option>
        <option value="true">1 (true)</option>
      </select>
    </div>
  {/if}

  {#if errors.default}
    <p class="error-text" id={`${idPrefix}-default-error`} role="alert">{errors.default}</p>
  {/if}
</div>

<style>
  .schema-column-fields {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .field-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    align-items: start;
  }

  .flag-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    padding: 9px 11px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }

  .check {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
    color: var(--text);
    cursor: pointer;
  }

  .check input {
    margin: 0;
    accent-color: var(--primary);
  }

  .check-disabled {
    color: var(--muted);
    cursor: not-allowed;
  }

  .check-disabled input {
    cursor: not-allowed;
  }

  @media (max-width: 520px) {
    .field-row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
