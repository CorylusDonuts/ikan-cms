<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import { popModal, pushModal } from '../lib/modal-state.svelte.ts';

  let {
    open = true,
    title,
    onclose,
    width = '440px',
    children,
  }: {
    open?: boolean;
    title: string;
    onclose: () => void;
    width?: string;
    children?: Snippet;
  } = $props();

  let dialogEl = $state<HTMLDivElement | undefined>(undefined);

  function handleKeydown(event: KeyboardEvent) {
    if (!open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onclose();
    }
  }

  // Track open modals globally (one count per open Modal instance) so global
  // keyboard shortcuts can ignore keys while any dialog is visible.
  $effect(() => {
    if (!open) return;
    pushModal();
    return () => {
      popModal();
    };
  });

  $effect(() => {
    if (!open) return;
    if (dialogEl === undefined) return;
    queueMicrotask(() => {
      if (dialogEl === undefined) return;
      const focusable = dialogEl.querySelector<HTMLElement>(
        '[data-autofocus], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])',
      );
      focusable?.focus();
    });
  });
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="modal-layer">
    <button type="button" class="modal-backdrop" aria-label="Close dialog" onclick={onclose}></button>
    <div
      class="modal"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      bind:this={dialogEl}
      style={`max-width:${width}`}
    >
      <header class="modal-header">
        <h2 class="modal-title">{title}</h2>
        <button type="button" class="btn btn-icon btn-ghost" aria-label="Close" onclick={onclose}>
          <Icon name="close" size={18} />
        </button>
      </header>
      <div class="modal-body">{@render children?.()}</div>
    </div>
  </div>
{/if}
