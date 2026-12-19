<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { api } from '../lib/api.ts';
  import { entryTypeLabel, entrySizeLabel } from '../lib/files-state.ts';
  import { errorMessage, formatDate } from '../lib/format.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { BlobMeta, FileEntry } from '../../types.ts';

  let {
    entry,
    onclose,
  }: {
    entry: FileEntry;
    onclose: () => void;
  } = $props();

  let meta = $state.raw<BlobMeta | null>(null);
  let loading = $state(untrack(() => !entry.isFolder));
  let loadError = $state('');
  let copied = $state(false);

  onMount(() => {
    if (entry.isFolder) return;
    let active = true;
    void (async () => {
      try {
        const fresh = await api.headFile(entry.key);
        if (!active) return;
        if (fresh === null) loadError = 'File no longer exists. Showing cached info.';
        else meta = fresh;
      } catch (err) {
        if (!active) return;
        loadError = errorMessage(err);
      } finally {
        if (active) loading = false;
      }
    })();
    return () => {
      active = false;
    };
  });

  const sizeLabel = $derived.by(() => {
    if (entry.isFolder) return 'N/A';
    const size = meta !== null ? meta.size : entry.size;
    return entrySizeLabel({ isFolder: false, size });
  });

  const uploadedLabel = $derived(
    formatDate((meta !== null ? meta.uploaded : undefined) ?? entry.uploaded ?? null),
  );
  const etagLabel = $derived(
    entry.isFolder ? 'N/A' : (meta?.etag ?? entry.etag ?? 'N/A'),
  );
  const contentTypeLabel = $derived.by(() => {
    if (entry.isFolder) return 'Folder';
    const ct = meta?.contentType ?? entry.contentType;
    return ct !== undefined && ct !== '' ? ct : 'N/A';
  });
  const typeLabel = $derived(entryTypeLabel(entry));
  const locationLabel = $derived(`/${entry.key}`);

  async function copyPath(): Promise<void> {
    const text = entry.key;
    let ok = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', 'true');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        ok = typeof document.execCommand === 'function' && document.execCommand('copy');
        area.remove();
      } catch {
        ok = false;
      }
    }
    if (ok) {
      copied = true;
      toast('Path copied', 'success');
      setTimeout(() => {
        copied = false;
      }, 1500);
    } else {
      toast('Could not copy path. Copy it manually.', 'error');
    }
  }
</script>

<Modal open title="Properties" {onclose} width="520px">
  <div class="props-dialog">
    {#if loading}
      <div class="props-loading">
        <Spinner size={16} label="Loading file metadata" />
        <span class="muted">Loading…</span>
      </div>
    {/if}
    {#if loadError !== ''}
      <p class="form-error" role="status">
        <Icon name="alert" size={15} />
        <span>{loadError}</span>
      </p>
    {/if}
    <dl class="props-list">
      <dt>Name</dt>
      <dd>{entry.name}</dd>
      <dt>Type</dt>
      <dd>{typeLabel}</dd>
      <dt>Full path</dt>
      <dd class="wrap">
        <code>{locationLabel}</code>
      </dd>
      <dt>Size</dt>
      <dd>{sizeLabel}</dd>
      <dt>Uploaded</dt>
      <dd>{uploadedLabel}</dd>
      <dt>ETag</dt>
      <dd class="wrap">{entry.isFolder ? 'N/A' : etagLabel}</dd>
      <dt>Content type</dt>
      <dd class="wrap">{contentTypeLabel}</dd>
    </dl>
    <div class="modal-actions">
      <button type="button" class="btn" onclick={() => void copyPath()}>
        <Icon name={copied ? 'check' : 'copy'} size={15} />
        {copied ? 'Copied' : 'Copy path'}
      </button>
      <button type="button" class="btn btn-primary" onclick={onclose}>Close</button>
    </div>
  </div>
</Modal>

<style>
  .props-dialog {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .props-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
  }

  .props-list {
    display: grid;
    grid-template-columns: minmax(90px, 130px) minmax(0, 1fr);
    gap: 8px 14px;
    margin: 0;
    font-size: 13.5px;
  }

  .props-list dt {
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding-top: 1px;
  }

  .props-list dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .props-list .wrap code {
    font-size: 12.5px;
    background: var(--surface-2);
    border-radius: 5px;
    padding: 2px 5px;
    overflow-wrap: anywhere;
    word-break: break-all;
  }

  .props-dialog .modal-actions {
    margin-top: 6px;
  }

  .form-error {
    margin: 0;
    align-items: center;
  }

  @media (max-width: 520px) {
    .props-list {
      grid-template-columns: minmax(0, 1fr);
      gap: 2px;
    }

    .props-list dt {
      margin-top: 8px;
    }
  }
</style>
