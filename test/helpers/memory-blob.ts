import type { BlobMeta, BlobObject, BlobStore } from '../../src/types.ts';

type Stored = {
  bytes: Uint8Array;
  etag: string;
  uploaded: string;
  contentType?: string;
  custom?: Record<string, string>;
};

function fnv1a(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function etagOf(bytes: Uint8Array): string {
  return `${fnv1a(bytes)}-${bytes.byteLength}`;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function collect(
  body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return new Uint8Array(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function encodeCursor(key: string): string {
  return Buffer.from(key, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): string {
  return Buffer.from(cursor, 'base64url').toString('utf8');
}

export function createMemoryBlob(): BlobStore {
  const store = new Map<string, Stored>();

  const toMeta = (key: string, s: Stored): BlobMeta => ({
    key,
    size: s.bytes.byteLength,
    etag: s.etag,
    uploaded: s.uploaded,
    contentType: s.contentType,
    custom: s.custom ? { ...s.custom } : undefined,
  });

  return {
    async head(key: string): Promise<BlobMeta | null> {
      const s = store.get(key);
      return s ? toMeta(key, s) : null;
    },

    async get(
      key: string,
      opts?: { range?: { offset: number; length: number } },
    ): Promise<BlobObject | null> {
      const s = store.get(key);
      if (!s) return null;
      const size = s.bytes.byteLength;
      let bodyBytes = s.bytes;
      if (opts?.range) {
        const offset = Math.max(0, Math.min(size, opts.range.offset));
        const end = Math.min(size, offset + Math.max(0, opts.range.length));
        bodyBytes = s.bytes.slice(offset, end);
      }
      return {
        key,
        size,
        etag: s.etag,
        uploaded: s.uploaded,
        contentType: s.contentType,
        body: streamOf(bodyBytes),
      };
    },

    async put(
      key: string,
      body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      meta?: { contentType?: string; custom?: Record<string, string> },
    ): Promise<BlobMeta> {
      const bytes = await collect(body);
      const stored: Stored = {
        bytes,
        etag: etagOf(bytes),
        uploaded: new Date().toISOString(),
        contentType: meta?.contentType,
        custom: meta?.custom ? { ...meta.custom } : undefined,
      };
      store.set(key, stored);
      return toMeta(key, stored);
    },

    async delete(key: string): Promise<boolean> {
      return store.delete(key);
    },

    async list(opts: {
      prefix?: string;
      cursor?: string;
      delimiter?: string;
      limit?: number;
    }): Promise<{ items: BlobMeta[]; prefixes: string[]; cursor: string | null }> {
      const prefix = opts.prefix ?? '';
      const delimiter = opts.delimiter;
      const limit = Math.max(1, Math.min(1000, opts.limit ?? 1000));

      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const last = opts.cursor ? decodeCursor(opts.cursor) : null;
      let i = last === null ? 0 : keys.findIndex((k) => k > last);
      if (i === -1) return { items: [], prefixes: [], cursor: null };

      const items: BlobMeta[] = [];
      const prefixes = new Set<string>();
      let count = 0;
      let lastConsumed: string | null = last;

      while (i < keys.length) {
        const key = keys[i];
        if (delimiter) {
          const rest = key.slice(prefix.length);
          const di = rest.indexOf(delimiter);
          if (di !== -1) {
            const pref = prefix + rest.slice(0, di + delimiter.length);
            if (prefixes.has(pref)) {
              // already counted in this page; skip rest of group
              while (i < keys.length && keys[i].startsWith(pref)) {
                lastConsumed = keys[i];
                i++;
              }
              continue;
            }
            if (count >= limit) {
              return { items, prefixes: [...prefixes].sort(), cursor: encodeCursor(lastConsumed!) };
            }
            prefixes.add(pref);
            count++;
            while (i < keys.length && keys[i].startsWith(pref)) {
              lastConsumed = keys[i];
              i++;
            }
            continue;
          }
        }

        if (count >= limit) {
          return { items, prefixes: [...prefixes].sort(), cursor: encodeCursor(lastConsumed!) };
        }
        items.push(toMeta(key, store.get(key)!));
        count++;
        lastConsumed = key;
        i++;
      }

      return { items, prefixes: [...prefixes].sort(), cursor: null };
    },
  };
}
