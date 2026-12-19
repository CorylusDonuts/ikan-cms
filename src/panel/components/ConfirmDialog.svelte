<script lang="ts">
  import Modal from './Modal.svelte';
  import Spinner from './Spinner.svelte';

  let {
    open = true,
    title,
    message = '',
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel',
    danger = true,
    busy = false,
    onconfirm,
    oncancel,
  }: {
    open?: boolean;
    title: string;
    message?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
    busy?: boolean;
    onconfirm: () => void;
    oncancel: () => void;
  } = $props();

  function handleClose() {
    if (!busy) oncancel();
  }
</script>

<Modal {open} {title} onclose={handleClose} width="420px">
  {#if message !== ''}
    <p class="confirm-message">{message}</p>
  {/if}
  <div class="modal-actions">
    <button type="button" class="btn btn-ghost" disabled={busy} onclick={oncancel}>
      {cancelLabel}
    </button>
    <button
      type="button"
      class="btn {danger ? 'btn-danger' : 'btn-primary'}"
      disabled={busy}
      onclick={onconfirm}
    >
      {#if busy}<Spinner size={14} />{/if}{confirmLabel}
    </button>
  </div>
</Modal>
