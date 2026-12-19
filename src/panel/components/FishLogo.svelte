<script lang="ts">
  let {
    size = 20,
    class: className = '',
  }: {
    size?: number | string;
    class?: string;
  } = $props();
</script>

<svg
  xmlns="http://www.w3.org/2000/svg"
  viewBox="0 0 36 24"
  width={size}
  height={size}
  class={className}
  aria-hidden="true"
  focusable="false"
>
  <path
    d="M2.5 12c3.8-5.9 11.3-7.8 17-5 3 1.5 5.3 3.5 6.8 5-1.5 1.5-3.8 3.5-6.8 5-5.7 2.8-13.2.9-17-5z"
    fill="currentColor"
  />
  <path
    d="M24.5 12c2.2-2.7 5.2-4.4 8.5-4.8-.9 2.7-.9 6.9 0 9.6-3.3-.4-6.3-2.1-8.5-4.8z"
    fill="currentColor"
  />
  <circle cx="10" cy="10.6" r="1.35" fill="var(--surface, #fff)" />
</svg>
