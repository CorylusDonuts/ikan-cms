<script lang="ts">
  import Icon from '../components/Icon.svelte';

  type FabItem = {
    id: string;
    label: string;
    icon: string;
    danger?: boolean;
    onselect: () => void;
  };

  let {
    open = $bindable(false),
    selectionCount = 0,
    items = [],
  }: {
    open?: boolean;
    selectionCount?: number;
    items?: FabItem[];
  } = $props();

  let wrapEl: HTMLDivElement | null | undefined = $state(undefined);

  // Close the menu whenever the selection mode/count changes or items vanish.
  $effect(() => {
    void selectionCount;
    void items.length;
    open = false;
  });

  function onWindowPointerDown(event: PointerEvent): void {
    if (!open) return;
    const target = event.target;
    if (wrapEl !== undefined && wrapEl !== null && target instanceof Node && wrapEl.contains(target)) {
      return;
    }
    open = false;
  }

  function choose(item: FabItem): void {
    open = false;
    item.onselect();
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} />

{#if items.length > 0}
  <div class="fab-wrap" bind:this={wrapEl}>
    {#if open}
      <button
        type="button"
        class="fab-backdrop"
        aria-label="Close actions menu"
        tabindex="-1"
        onclick={() => (open = false)}
      ></button>
      <div
        class="fab-menu"
        role="menu"
        aria-label={selectionCount > 0 ? 'Selection actions' : 'Add or upload'}
      >
        {#if selectionCount > 0}
          <div class="fab-menu-head">{selectionCount} selected</div>
        {/if}
        {#each items as item (item.id)}
          <button
            type="button"
            role="menuitem"
            class="fab-item"
            class:fab-item-danger={item.danger === true}
            onclick={() => choose(item)}
          >
            <Icon name={item.icon} size={17} />
            <span>{item.label}</span>
          </button>
        {/each}
      </div>
    {/if}
    <div class="fab-stack">
      {#if selectionCount === 0}
        <button
          type="button"
          class="fab-btn"
          aria-label="Add or upload"
          aria-haspopup="menu"
          aria-expanded={open}
          onclick={() => (open = !open)}
        >
          <Icon name="plus" size={24} strokeWidth={2.2} />
        </button>
      {:else}
        <button
          type="button"
          class="fab-btn"
          aria-label={`Actions for ${selectionCount} selected`}
          aria-haspopup="menu"
          aria-expanded={open}
          onclick={() => (open = !open)}
        >
          <Icon name="ellipsis" size={26} strokeWidth={2.6} />
          <span class="fab-count" aria-hidden="true">{selectionCount > 99 ? '99+' : selectionCount}</span>
        </button>
      {/if}
    </div>
  </div>
{/if}

<style>
  .fab-wrap {
    position: fixed;
    right: 22px;
    bottom: 22px;
    z-index: 55;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 10px;
  }

  .fab-stack {
    position: relative;
    z-index: 4;
  }

  .fab-btn {
    position: relative;
    width: 56px;
    height: 56px;
    border-radius: 50%;
    border: 0;
    background: var(--primary);
    color: var(--on-primary);
    display: grid;
    place-items: center;
    cursor: pointer;
    box-shadow: var(--shadow-lg);
    transition: background 0.12s ease, transform 0.12s ease;
  }

  .fab-btn:hover {
    background: var(--primary-hover);
  }

  .fab-btn:active {
    transform: scale(0.97);
  }

  .fab-btn:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 3px;
  }

  .fab-count {
    position: absolute;
    top: -4px;
    right: -4px;
    min-width: 22px;
    height: 22px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--danger);
    color: var(--on-danger);
    font-size: 11px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 2px solid var(--surface);
    box-sizing: border-box;
  }

  .fab-menu {
    position: relative;
    z-index: 3;
    order: -1;
    min-width: 210px;
    max-width: min(280px, calc(100vw - 32px));
    max-height: min(60vh, 420px);
    overflow-y: auto;
    padding: 6px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    box-shadow: var(--shadow-lg);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .fab-menu-head {
    padding: 6px 10px 8px;
    margin-bottom: 4px;
    border-bottom: 1px solid var(--border);
    font-size: 12px;
    color: var(--muted);
  }

  .fab-item {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 40px;
    padding: 8px 10px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13.5px;
    text-align: left;
    cursor: pointer;
  }

  .fab-item:hover {
    background: var(--surface-2);
  }

  .fab-item:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: -2px;
  }

  .fab-item-danger {
    color: var(--danger-text);
  }

  .fab-backdrop {
    display: none;
  }

  @media (max-width: 640px) {
    .fab-wrap {
      right: 16px;
      bottom: 16px;
    }

    .fab-backdrop {
      display: block;
      position: fixed;
      inset: 0;
      z-index: 1;
      border: 0;
      padding: 0;
      background: var(--overlay);
      cursor: default;
    }

    .fab-menu {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 3;
      min-width: 0;
      max-width: none;
      max-height: 72vh;
      border-radius: 16px 16px 0 0;
      border-bottom: 0;
      padding: 12px 12px calc(16px + env(safe-area-inset-bottom, 0px));
      box-shadow: var(--shadow-lg);
    }

    .fab-item {
      min-height: 46px;
      font-size: 15px;
    }
  }
</style>
