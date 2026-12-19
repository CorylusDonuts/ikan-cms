// Byte-bounded LRU cache with optional TTL. See PLAN.md §4.4.

export type ByteLruOptions = {
  maxBytes: number;
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
};

type Entry<T> = {
  value: T;
  bytes: number;
  expiresAt: number | undefined;
};

const encoder = new TextEncoder();

function sizeOfValue(value: unknown): number {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  if (typeof json === 'string') return encoder.encode(json).length;
  try {
    return String(value).length * 2;
  } catch {
    return 0;
  }
}

export class ByteLru<T> {
  readonly #maxBytes: number;
  readonly #maxEntries: number;
  readonly #ttlMs: number | undefined;
  readonly #now: () => number;
  readonly #map = new Map<string, Entry<T>>();
  #bytes = 0;
  #hits = 0;
  #misses = 0;

  constructor(opts: ByteLruOptions) {
    this.#maxBytes = opts.maxBytes;
    this.#maxEntries = opts.maxEntries ?? 10_000;
    this.#ttlMs = opts.ttlMs;
    this.#now = opts.now ?? Date.now;
  }

  get(key: string): T | undefined {
    const entry = this.#map.get(key);
    if (entry === undefined) {
      this.#misses++;
      return undefined;
    }
    if (entry.expiresAt !== undefined && this.#now() >= entry.expiresAt) {
      this.#deleteEntry(key, entry);
      this.#misses++;
      return undefined;
    }
    // Refresh recency: re-insert at the end of the Map's iteration order.
    this.#map.delete(key);
    this.#map.set(key, entry);
    this.#hits++;
    return entry.value;
  }

  set(key: string, value: T, opts?: { bytes?: number; ttlMs?: number }): void {
    const bytes = opts?.bytes !== undefined ? opts.bytes : sizeOfValue(value);
    if (bytes > this.#maxBytes) return;

    const existing = this.#map.get(key);
    if (existing !== undefined) {
      this.#map.delete(key);
      this.#bytes -= existing.bytes;
    }

    const ttlMs = opts?.ttlMs !== undefined ? opts.ttlMs : this.#ttlMs;
    const expiresAt = ttlMs !== undefined ? this.#now() + ttlMs : undefined;
    this.#map.set(key, { value, bytes, expiresAt });
    this.#bytes += bytes;

    while (this.#map.size > this.#maxEntries || this.#bytes > this.#maxBytes) {
      const oldest = this.#map.keys().next();
      if (oldest.done === true) break;
      const oldestKey = oldest.value;
      const oldestEntry = this.#map.get(oldestKey);
      if (oldestEntry !== undefined) this.#deleteEntry(oldestKey, oldestEntry);
    }
  }

  delete(key: string): boolean {
    const entry = this.#map.get(key);
    if (entry === undefined) return false;
    this.#deleteEntry(key, entry);
    return true;
  }

  clear(): void {
    this.#map.clear();
    this.#bytes = 0;
  }

  stats(): { bytes: number; entries: number; hits: number; misses: number } {
    return {
      bytes: this.#bytes,
      entries: this.#map.size,
      hits: this.#hits,
      misses: this.#misses,
    };
  }

  #deleteEntry(key: string, entry: Entry<T>): void {
    this.#map.delete(key);
    this.#bytes -= entry.bytes;
  }
}
