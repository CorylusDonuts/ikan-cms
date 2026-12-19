<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { api } from '../lib/api.ts';
  import {
    TEXT_PREVIEW_MAX_BYTES,
    entryDateLabel,
    entrySizeLabel,
    entryTypeLabel,
    fileKind,
  } from '../lib/files-state.ts';
  import type { FileKind } from '../lib/files-state.ts';
  import { errorMessage } from '../lib/format.ts';
  import { toastError } from '../lib/toast.svelte.ts';
  import type { FileEntry } from '../../types.ts';

  let {
    entry,
    onclose,
  }: {
    entry: FileEntry;
    onclose: () => void;
  } = $props();

  const kind: FileKind = untrack(() => fileKind(entry));
  const isText = kind === 'text';
  const isMedia = kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf';
  const hasPreview = isText || isMedia;

  let loading = $state(hasPreview);
  let error = $state('');
  let tooLarge = $state(false);
  let url = $state<string | null>(null);
  let textContent = $state<string | null>(null);
  let downloading = $state(false);
  let objectUrl: string | null = null;
  // Set when the component is destroyed (dialog closed) so in-flight async
  // loads do not create/assign object URLs after teardown.
  let destroyed = false;

  const MIME_BY_EXT: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    avif: 'image/avif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    m4v: 'video/x-m4v',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    ogv: 'video/ogg',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    opus: 'audio/opus',
    pdf: 'application/pdf',
  };

  function guessedMime(): string | null {
    const dot = entry.name.lastIndexOf('.');
    if (dot <= 0) return null;
    const ext = entry.name.slice(dot + 1).toLowerCase();
    return MIME_BY_EXT[ext] ?? null;
  }

  function revoke(): void {
    if (objectUrl !== null) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
    url = null;
  }

  function formatLimit(): string {
    return `${Math.round(TEXT_PREVIEW_MAX_BYTES / 1024)} KiB`;
  }

  async function load(): Promise<void> {
    loading = true;
    error = '';
    tooLarge = false;
    try {
      if (isText) {
        if (typeof entry.size === 'number' && entry.size > TEXT_PREVIEW_MAX_BYTES) {
          tooLarge = true;
          return;
        }
        const res = await api.downloadFile(entry.key);
        const raw = await res.text();
        if (destroyed) return;
        if (typeof entry.size !== 'number' && raw.length > TEXT_PREVIEW_MAX_BYTES) {
          tooLarge = true;
        } else {
          textContent = raw;
        }
      } else if (isMedia) {
        const res = await api.downloadFile(entry.key);
        let blob = await res.blob();
        if (destroyed) return;
        const mime = guessedMime();
        if (mime !== null && (blob.type === '' || blob.type === 'application/octet-stream')) {
          blob = new Blob([blob], { type: mime });
        }
        revoke();
        const nextUrl = URL.createObjectURL(blob);
        if (destroyed) {
          URL.revokeObjectURL(nextUrl);
          return;
        }
        objectUrl = nextUrl;
        url = nextUrl;
      }
    } catch (err) {
      if (destroyed) return;
      error = errorMessage(err);
    } finally {
      if (!destroyed) loading = false;
    }
  }

  onMount(() => {
    destroyed = false;
    if (hasPreview) void load();
    return () => {
      destroyed = true;
      revoke();
    };
  });

  function triggerDownload(blob: Blob, name: string): void {
    const objectHref = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectHref;
    anchor.download = name;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectHref), 1000);
  }

  async function download(): Promise<void> {
    if (downloading) return;
    downloading = true;
    try {
      const res = await api.downloadFile(entry.key);
      const blob = await res.blob();
      triggerDownload(blob, entry.name);
    } catch (err) {
      toastError(err);
    } finally {
      downloading = false;
    }
  }
</script>

<Modal open title={entry.name} {onclose} width="min(880px, 100%)">
  <div class="preview-dialog">
    {#if loading}
      <div class="preview-state">
        <Spinner size={20} label="Loading preview" />
        <span class="muted">Loading preview…</span>
      </div>
    {:else if error !== ''}
      <div class="preview-state">
        <p class="form-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{error}</span>
        </p>
        <button type="button" class="btn" onclick={() => void download()} disabled={downloading}>
          <Icon name="download" size={15} /> Download
        </button>
      </div>
    {:else if tooLarge}
      <div class="preview-state">
        <p class="muted">
          File too large to preview (limit {formatLimit()}).
        </p>
        <button type="button" class="btn" onclick={() => void download()} disabled={downloading}>
          <Icon name="download" size={15} /> Download
        </button>
      </div>
    {:else if kind === 'image' && url !== null}
      <div class="preview-image">
        <img src={url} alt={entry.name} />
      </div>
    {:else if kind === 'video' && url !== null}
      <div class="preview-video">
        <video controls src={url}><track kind="captions" /></video>
      </div>
    {:else if kind === 'audio' && url !== null}
      <div class="preview-audio">
        <div class="audio-icon"><Icon name="audio" size={36} /></div>
        <audio controls src={url}></audio>
      </div>
    {:else if kind === 'pdf' && url !== null}
      <iframe class="preview-pdf" src={url} title={entry.name}></iframe>
    {:else if isText && textContent !== null}
      <pre class="preview-text">{textContent}</pre>
    {:else}
      <div class="preview-meta">
        <div class="meta-icon"><Icon name="file" size={30} /></div>
        <p class="meta-title">{entry.name}</p>
        <p class="muted">Preview unavailable.</p>
        <dl class="meta-list">
          <dt>Type</dt>
          <dd>{entryTypeLabel(entry)}</dd>
          <dt>Size</dt>
          <dd>{entrySizeLabel(entry)}</dd>
          <dt>Uploaded</dt>
          <dd>{entryDateLabel(entry)}</dd>
        </dl>
      </div>
    {/if}

    <div class="preview-footer">
      <span class="muted preview-sub">
        {entryTypeLabel(entry)} · {entrySizeLabel(entry)}
      </span>
      <div class="preview-actions">
        <button type="button" class="btn" onclick={() => void download()} disabled={downloading}>
          {#if downloading}<Spinner size={14} />{:else}<Icon name="download" size={15} />{/if} Download
        </button>
        <button type="button" class="btn btn-primary" onclick={onclose}>Close</button>
      </div>
    </div>
  </div>
</Modal>

<style>
  .preview-dialog {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .preview-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    min-height: 160px;
    text-align: center;
  }

  .preview-state .form-error {
    margin: 0;
    align-items: center;
  }

  .preview-image {
    display: grid;
    place-items: center;
    background: var(--surface-2);
    border-radius: var(--radius-sm);
    padding: 12px;
    min-height: 120px;
  }

  .preview-image img {
    max-width: 100%;
    max-height: min(62vh, 560px);
    object-fit: contain;
    border-radius: 6px;
  }

  .preview-video {
    display: grid;
    place-items: center;
    background: #000;
    border-radius: var(--radius-sm);
    overflow: hidden;
  }

  .preview-video video {
    width: 100%;
    max-height: min(62vh, 560px);
  }

  .preview-audio {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    padding: 22px 12px;
    background: var(--surface-2);
    border-radius: var(--radius-sm);
  }

  .audio-icon {
    width: 64px;
    height: 64px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--surface);
    color: var(--primary-text);
    border: 1px solid var(--border);
  }

  .preview-audio audio {
    width: min(420px, 100%);
  }

  .preview-pdf {
    width: 100%;
    height: min(64vh, 580px);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }

  .preview-text {
    margin: 0;
    padding: 12px 14px;
    max-height: min(60vh, 540px);
    overflow: auto;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-family: var(--font-mono);
    font-size: 12.5px;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    tab-size: 2;
  }

  .preview-meta {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 20px 12px;
    text-align: center;
  }

  .meta-icon {
    width: 56px;
    height: 56px;
    border-radius: 14px;
    display: grid;
    place-items: center;
    background: var(--surface-2);
    color: var(--muted);
  }

  .meta-title {
    margin: 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .meta-list {
    display: grid;
    grid-template-columns: auto auto;
    gap: 3px 12px;
    margin: 6px 0 0;
    font-size: 12.5px;
    text-align: left;
  }

  .meta-list dt {
    color: var(--muted);
  }

  .meta-list dd {
    margin: 0;
  }

  .preview-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }

  .preview-sub {
    font-size: 12.5px;
  }

  .preview-actions {
    display: flex;
    gap: 8px;
    margin-left: auto;
  }
</style>
