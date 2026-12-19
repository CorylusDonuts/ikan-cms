<script lang="ts">
  import { onMount } from 'svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { api } from '../lib/api.ts';
  import { basePath, panelUrl } from '../lib/base.ts';
  import { canTable, hasWildcardTable } from '../lib/capabilities.ts';
  import { errorMessage } from '../lib/format.ts';
  import { isSystemTable } from '../lib/query.ts';
  import { handleLinkClick } from '../lib/router.svelte.ts';
  import { sessionStore } from '../lib/session.svelte.ts';
  import type { RolePermissions, TableSchema } from '../../types.ts';

  let { params = {}, query = {} }: {
    params?: Record<string, string>;
    query?: Record<string, string>;
  } = $props();


  const EMPTY_PERMS: RolePermissions = { tables: {}, folders: {} };

  const session = $derived(sessionStore.session);
  const perms = $derived(session !== null ? session.permissions : EMPTY_PERMS);
  const base = basePath();

  let tables = $state<TableSchema[] | null>(null);
  let loading = $state(true);
  let refreshing = $state(false);
  let error = $state<string | null>(null);
  let requestSeq = 0;

  async function load(initial: boolean): Promise<void> {
    const seq = ++requestSeq;
    error = null;
    if (initial) loading = true;
    else refreshing = true;
    try {
      const result = await api.schema();
      if (seq !== requestSeq) return;
      tables = result;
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

  onMount(() => {
    void load(true);
  });

  type TableCard = {
    schema: TableSchema;
    read: boolean;
    write: boolean;
    del: boolean;
    editSchema: boolean;
    system: boolean;
  };

  const cards = $derived.by((): TableCard[] => {
    if (tables === null) return [];
    return tables.map((schema) => {
      const read = canTable(perms, schema.name, 'read');
      const write = canTable(perms, schema.name, 'write');
      const del = canTable(perms, schema.name, 'delete');
      const system = isSystemTable(schema.name);
      return {
        schema,
        read,
        write,
        del,
        editSchema: !system && (write || del),
        system,
      };
    });
  });

  const groups = $derived.by((): Array<{ key: string; label: string | null; cards: TableCard[] }> => {
    const userCards = cards.filter((card) => !card.system);
    const systemCards = cards.filter((card) => card.system);
    const result: Array<{ key: string; label: string | null; cards: TableCard[] }> = [];
    if (userCards.length > 0) result.push({ key: 'user', label: null, cards: userCards });
    if (systemCards.length > 0) result.push({ key: 'system', label: 'System', cards: systemCards });
    return result;
  });

  const canCreateTable = $derived(hasWildcardTable(perms, 'write'));
  const canListAnyTable = $derived(hasWildcardTable(perms, 'read'));

  function refresh(): void {
    void load(tables === null);
  }

  function permissionsLabel(card: TableCard): string {
    const actions: string[] = [];
    if (card.read) actions.push('read');
    if (card.write) actions.push('write');
    if (card.del) actions.push('delete');
    return actions.length === 0 ? 'no permissions' : actions.join(', ');
  }
</script>

<section class="screen">
  <header class="screen-header">
    <div>
      <h1>Tables</h1>
    </div>
    <div class="tables-actions">
      <button
        type="button"
        class="btn"
        onclick={refresh}
        disabled={loading || refreshing}
        aria-label="Refresh tables"
      >
        {#if refreshing}
          <Spinner size={14} label="Refreshing tables" />
        {:else}
          <Icon name="refresh" size={15} />
        {/if}
        Refresh
      </button>
      {#if canCreateTable}
        <a
          class="btn btn-primary"
          href={panelUrl(base, '/tables?new=1')}
          onclick={handleLinkClick}
        >
          <Icon name="plus" size={16} />
          New table
        </a>
      {/if}
    </div>
  </header>

  {#if loading && tables === null}
    <div class="card state-card" role="status" aria-live="polite">
      <Spinner size={26} label="Loading tables" />
      <p class="muted">Loading tables…</p>
    </div>
  {:else if error !== null && tables === null}
    <div class="card state-card" role="alert">
      <div class="empty-icon"><Icon name="alert" size={26} /></div>
      <h2 class="empty-title">Could not load tables</h2>
      <p class="empty-description">{error}</p>
      <button type="button" class="btn btn-primary" onclick={() => load(true)}>
        <Icon name="refresh" size={15} />
        Retry
      </button>
    </div>
  {:else}
    {#if error !== null}
      <div class="form-error tables-inline-error" role="alert">
        <Icon name="alert" size={16} />
        <span class="tables-inline-error-text">{error}</span>
        <button type="button" class="btn btn-sm" onclick={refresh}>Retry</button>
      </div>
    {/if}

    {#if cards.length === 0}
      {#if canListAnyTable}
        <EmptyState title="No tables yet." icon="table">
          {#if canCreateTable}
            <a
              class="btn btn-primary"
              href={panelUrl(base, '/tables?new=1')}
              onclick={handleLinkClick}
            >
              <Icon name="plus" size={16} />
              New table
            </a>
          {/if}
        </EmptyState>
      {:else}
        <EmptyState title="No tables available." icon="table" />
      {/if}
    {:else}
      {#each groups as group (group.key)}
        {#if group.label !== null}
          <div class="section-divider" role="separator" aria-label={group.label}>
            <span>{group.label}</span>
          </div>
        {/if}
        <div class="table-grid">
          {#each group.cards as card (card.schema.name)}
            <article class="card table-card">
              <div class="table-card-head">
                <div class="table-card-title">
                  <span class="table-icon"><Icon name="table" size={18} /></span>
                  <h2 title={card.schema.name}>{card.schema.name}</h2>
                </div>
                {#if card.system}
                  <span class="badge" title="System table">system</span>
                {/if}
              </div>

              <dl class="table-stats">
                <div>
                  <dt>Columns</dt>
                  <dd>{card.schema.columns.length}</dd>
                </div>
                <div>
                  <dt>Indexes</dt>
                  <dd>{card.schema.indexes.length}</dd>
                </div>
              </dl>

              <div
                class="perm-badges"
                aria-label={`Your permissions on ${card.schema.name}: ${permissionsLabel(card)}`}
              >
                {#if card.read}
                  <span class="badge badge-read">read</span>
                {/if}
                {#if card.write}
                  <span class="badge badge-write">write</span>
                {/if}
                {#if card.del}
                  <span class="badge badge-delete">delete</span>
                {/if}
                {#if !card.read && !card.write && !card.del}
                  <span class="badge">no permissions</span>
                {/if}
              </div>

              <div class="table-card-actions">
                {#if card.read}
                  <a
                    class="btn btn-primary btn-sm"
                    href={panelUrl(base, `/tables/${encodeURIComponent(card.schema.name)}`)}
                    onclick={handleLinkClick}
                  >
                    <Icon name="table" size={15} />
                    Open rows
                  </a>
                {:else}
                  <span class="muted no-read">No read access to rows</span>
                {/if}
                {#if card.editSchema}
                  <a
                    class="btn btn-sm"
                    href={panelUrl(base, `/tables/${encodeURIComponent(card.schema.name)}/edit`)}
                    onclick={handleLinkClick}
                  >
                    <Icon name="edit" size={15} />
                    Edit schema
                  </a>
                {/if}
              </div>
            </article>
          {/each}
        </div>
      {/each}
    {/if}
  {/if}
</section>

<style>
  .tables-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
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

  .tables-inline-error {
    align-items: center;
    margin-bottom: 14px;
  }

  .tables-inline-error-text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .section-divider {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 20px 0 12px;
    color: var(--muted);
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .section-divider::before,
  .section-divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--border);
  }

  .section-divider:first-child {
    margin-top: 0;
  }

  .table-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
    gap: 14px;
  }

  .table-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }

  .table-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }

  .table-card-title {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
  }

  .table-card-title h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 650;
    letter-spacing: -0.01em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .table-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    border-radius: 8px;
    background: var(--primary-soft);
    color: var(--primary-text);
    flex-shrink: 0;
  }

  .table-stats {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    padding: 9px 11px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }

  .table-stats dt {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
  }

  .table-stats dd {
    margin: 1px 0 0;
    font-size: 16px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
  }

  .perm-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-height: 20px;
  }

  .badge-read {
    color: var(--success-text);
    background: var(--success-soft);
    border-color: var(--success-border);
  }

  .badge-write {
    color: var(--primary-text);
    background: var(--primary-soft);
    border-color: var(--info-border);
  }

  .badge-delete {
    color: var(--danger-text);
    background: var(--danger-soft);
    border-color: var(--danger-border);
  }

  .table-card-actions {
    margin-top: auto;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 4px;
  }

  .btn-sm {
    padding: 6px 10px;
    font-size: 12.5px;
  }

  .no-read {
    font-size: 12px;
  }
</style>
