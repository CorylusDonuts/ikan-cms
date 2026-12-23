import type { AssetManifest } from '../types.ts';

export const defaultAssets: AssetManifest = {
  'index.html': {
    body: '<!doctype html><html><head><meta charset="utf-8"><title>@ikan/cms</title></head><body></body></html>',
    contentType: 'text/html; charset=utf-8',
  },
};

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const REVALIDATE_CACHE = 'public, max-age=0, must-revalidate';
const BASE_PATH_TOKEN = '__CMS_BASE_PATH_JSON__';

function serializeBasePathJson(basePath: string): string {
  return JSON.stringify(basePath).replaceAll('<', '\\u003c');
}

function substituteIndexBody(
  body: string | Uint8Array,
  replacement: string,
): string | Uint8Array {
  if (typeof body === 'string') {
    return body.replaceAll(BASE_PATH_TOKEN, () => replacement);
  }
  const text = new TextDecoder().decode(body);
  if (!text.includes(BASE_PATH_TOKEN)) return body;
  return new TextEncoder().encode(text.replaceAll(BASE_PATH_TOKEN, () => replacement));
}

function isHashLikeKey(key: string): boolean {
  if (!key.startsWith('assets/')) return false;
  // Only the filename/base segment can carry a content hash. Directory
  // segments (e.g. a long plugin id under assets/plugins/<id>/) must not make
  // unhashed files immutable.
  const lastSlash = key.lastIndexOf('/');
  const filename = lastSlash === -1 ? key : key.slice(lastSlash + 1);
  // Split on dot delimiters so hashes like "app.abc12345.js" are detected;
  // hyphenated names like "app-ABCDEFGH.js" stay a single token.
  const tokens = filename.split('.');
  return tokens.some((token) => /^[A-Za-z0-9_-]{8,}$/.test(token));
}

function serveEntry(
  entry: { body: string | Uint8Array; contentType: string },
  key: string,
  method: string,
  indexReplacement?: string,
): Response {
  const headers = new Headers();
  headers.set('content-type', entry.contentType);
  headers.set('cache-control', isHashLikeKey(key) ? IMMUTABLE_CACHE : REVALIDATE_CACHE);
  const bodyValue =
    indexReplacement === undefined
      ? entry.body
      : substituteIndexBody(entry.body, indexReplacement);
  const length =
    typeof bodyValue === 'string'
      ? new TextEncoder().encode(bodyValue).byteLength
      : bodyValue.byteLength;
  headers.set('content-length', String(length));
  const body: BodyInit | null =
    method === 'HEAD' ? null : typeof bodyValue === 'string' ? bodyValue : new Uint8Array(bodyValue);
  return new Response(body, { status: 200, headers });
}

export function createAssetHandler(
  manifest: AssetManifest | undefined,
  basePath: string,
): (method: string, path: string) => Response | null {
  const basePathJson = serializeBasePathJson(basePath);
  return (method: string, path: string): Response | null => {
    if (!manifest) return null;
    if (method !== 'GET' && method !== 'HEAD') return null;

    const hasOwn = (key: string): boolean => Object.prototype.hasOwnProperty.call(manifest, key);

    if (path === '' || path === '/index.html') {
      if (!hasOwn('index.html')) return null;
      return serveEntry(manifest['index.html']!, 'index.html', method, basePathJson);
    }

    const key = path.startsWith('/') ? path.slice(1) : path;
    if (hasOwn(key)) {
      if (key === 'index.html') {
        return serveEntry(manifest[key]!, key, method, basePathJson);
      }
      return serveEntry(manifest[key]!, key, method);
    }

    const lastSegment = key.slice(key.lastIndexOf('/') + 1);
    const isPanelPluginPath = key === 'plugins' || key.startsWith('plugins/');
    if (lastSegment.includes('.') && !isPanelPluginPath) {
      const headers = new Headers();
      headers.set('content-type', 'text/plain; charset=utf-8');
      const body = method === 'HEAD' ? null : 'Not Found';
      return new Response(body, { status: 404, headers });
    }

    if (!hasOwn('index.html')) return null;
    return serveEntry(manifest['index.html']!, 'index.html', method, basePathJson);
  };
}
