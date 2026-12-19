<script lang="ts">
  import Icon from './Icon.svelte';
  import { dismissToast, toastStore } from '../lib/toast.svelte.ts';
</script>

<div class="toast-host" aria-live="polite" aria-atomic="false">
  {#each toastStore.items as item (item.id)}
    <div
      class="toast toast-{item.kind}"
      role={item.kind === 'error' ? 'alert' : 'status'}
    >
      <span class="toast-icon">
        <Icon
          name={item.kind === 'error' ? 'alert' : item.kind === 'success' ? 'check' : 'info'}
          size={16}
        />
      </span>
      <span class="toast-message">{item.message}</span>
      <button
        type="button"
        class="toast-close"
        aria-label="Dismiss notification"
        onclick={() => dismissToast(item.id)}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  {/each}
</div>
