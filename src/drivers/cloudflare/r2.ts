import type { BlobMeta, BlobObject, BlobStore } from '../../types.ts';

// Structural local types: this adapter must not depend on @cloudflare/workers-types.
type R2HttpMetadataLike = {
  contentType?: string;
};

type R2ObjectLike = {
  key: string;
  size: number;
  etag?: string;
  uploaded?: Date | string;
  httpMetadata?: R2HttpMetadataLike;
  customMetadata?: Record<string, string>;
};

type R2ObjectBodyLike = R2ObjectLike & {
  body: ReadableStream<Uint8Array>;
};

type R2ListResultLike = {
  objects: R2ObjectLike[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes?: string[];
};

type R2PutOptionsLike = {
  httpMetadata?: R2HttpMetadataLike;
  customMetadata?: Record<string, string>;
};

type R2ListOptionsLike = {
  prefix?: string;
  cursor?: string;
  delimiter?: string;
  limit?: number;
};

export type R2BucketLike = {
  head(key: string): Promise<R2ObjectLike | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectLike | null | undefined>;
  delete(key: string): Promise<unknown>;
  list(options?: R2ListOptionsLike): Promise<R2ListResultLike>;
};

function uploadedIso(uploaded: Date | string | undefined): string | undefined {
  if (uploaded === undefined) return undefined;
  if (uploaded instanceof Date) return uploaded.toISOString();
  return uploaded;
}

function toBlobMeta(obj: R2ObjectLike): BlobMeta {
  const meta: BlobMeta = { key: obj.key, size: obj.size };
  if (obj.etag !== undefined) meta.etag = obj.etag;
  const uploaded = uploadedIso(obj.uploaded);
  if (uploaded !== undefined) meta.uploaded = uploaded;
  const contentType = obj.httpMetadata?.contentType;
  if (contentType !== undefined) meta.contentType = contentType;
  if (obj.customMetadata !== undefined) meta.custom = { ...obj.customMetadata };
  return meta;
}

function toBlobObject(obj: R2ObjectBodyLike, fallbackKey: string): BlobObject {
  const result: BlobObject = {
    key: obj.key ?? fallbackKey,
    size: obj.size,
    body: obj.body,
  };
  if (obj.etag !== undefined) result.etag = obj.etag;
  const uploaded = uploadedIso(obj.uploaded);
  if (uploaded !== undefined) result.uploaded = uploaded;
  const contentType = obj.httpMetadata?.contentType;
  if (contentType !== undefined) result.contentType = contentType;
  return result;
}

export function r2Store(bucket: R2BucketLike): BlobStore {
  return {
    async head(key: string): Promise<BlobMeta | null> {
      const obj = await bucket.head(key);
      return obj ? toBlobMeta(obj) : null;
    },

    async get(
      key: string,
      opts?: { range?: { offset: number; length: number } },
    ): Promise<BlobObject | null> {
      const range = opts?.range;
      const obj = range
        ? await bucket.get(key, { range: { offset: range.offset, length: range.length } })
        : await bucket.get(key);
      if (!obj) return null;
      return toBlobObject(obj, key);
    },

    async put(
      key: string,
      body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      meta?: { contentType?: string; custom?: Record<string, string> },
    ): Promise<BlobMeta> {
      const options: R2PutOptionsLike = {};
      if (meta?.contentType !== undefined) {
        options.httpMetadata = { contentType: meta.contentType };
      }
      if (meta?.custom !== undefined) {
        options.customMetadata = { ...meta.custom };
      }
      const hasOptions =
        options.httpMetadata !== undefined || options.customMetadata !== undefined;
      const obj = hasOptions
        ? await bucket.put(key, body, options)
        : await bucket.put(key, body);
      if (obj) return toBlobMeta(obj);

      const fallback = await bucket.head(key);
      if (fallback) return toBlobMeta(fallback);

      const created: BlobMeta = { key, size: 0 };
      if (meta?.contentType !== undefined) created.contentType = meta.contentType;
      if (meta?.custom !== undefined) created.custom = { ...meta.custom };
      return created;
    },

    async delete(key: string): Promise<boolean> {
      const result = await bucket.delete(key);
      return typeof result === 'boolean' ? result : true;
    },

    async list(opts: {
      prefix?: string;
      cursor?: string;
      delimiter?: string;
      limit?: number;
    }): Promise<{ items: BlobMeta[]; prefixes: string[]; cursor: string | null }> {
      const result = await bucket.list(opts);
      return {
        items: (result.objects ?? []).map(toBlobMeta),
        prefixes: result.delimitedPrefixes ?? [],
        cursor: result.truncated ? (result.cursor ?? null) : null,
      };
    },
  };
}
