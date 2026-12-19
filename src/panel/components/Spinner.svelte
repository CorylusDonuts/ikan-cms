<script lang="ts">
  let {
    label = 'Loading',
    size = 20,
  }: {
    label?: string;
    size?: number | string;
  } = $props();
</script>

<span
  class="spinner"
  role="status"
  aria-label={label}
  style={`width:${size}px;height:${size}px`}
></span>
