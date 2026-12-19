<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';

  let {
    title,
    description = '',
    icon = 'info',
    children,
  }: {
    title: string;
    description?: string;
    icon?: string;
    children?: Snippet;
  } = $props();
</script>

<div class="empty-state">
  <div class="empty-icon"><Icon name={icon} size={26} /></div>
  <h2 class="empty-title">{title}</h2>
  {#if description !== ''}
    <p class="empty-description">{description}</p>
  {/if}
  {#if children}
    <div class="empty-actions">{@render children()}</div>
  {/if}
</div>
