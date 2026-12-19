<script lang="ts">
  import Icon from './Icon.svelte';
  import { themeStore, toggleTheme } from '../lib/theme.svelte.ts';

  let { class: className = '' }: { class?: string } = $props();

  const isDark = $derived(themeStore.theme === 'dark');
  const label = $derived(isDark ? 'Switch to light theme' : 'Switch to dark theme');
</script>

<button
  type="button"
  class={`btn btn-ghost btn-icon theme-toggle ${className}`.trim()}
  aria-label={label}
  title={label}
  onclick={() => toggleTheme()}
>
  <Icon name={isDark ? 'sun' : 'moon'} size={18} />
</button>
