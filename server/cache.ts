/**
 * Memo with stale-while-revalidate: a cached value is served immediately at
 * any age; if it is older than the TTL a refresh runs in the background for
 * the next reader. Concurrent loads of one key are shared. A background
 * warmer (server/index.ts) keeps the hot keys fresh so readers never wait.
 */
export class TtlCache {
  private values = new Map<string, { at: number; value: unknown }>();
  private inflight = new Map<string, Promise<unknown>>();
  constructor(private ttlMs: number) {}

  /** Cached value if present (any age), else load and cache. Stale values
   *  trigger a background refresh. With `maxAgeMs`, a value older than that
   *  is not served: the reader waits for a fresh load instead. */
  async get<T>(key: string, load: () => Promise<T>, maxAgeMs?: number): Promise<T> {
    const hit = this.values.get(key);
    if (hit && maxAgeMs !== undefined && Date.now() - hit.at > maxAgeMs) return this.refresh(key, load);
    if (hit) {
      if (Date.now() - hit.at >= this.ttlMs) void this.refresh(key, load).catch(() => {});
      return hit.value as T;
    }
    return this.refresh(key, load);
  }

  /** Load now and replace the cached value; shares an in-flight load. */
  refresh<T>(key: string, load: () => Promise<T>): Promise<T> {
    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;
    const p = load()
      .then((value) => {
        this.values.set(key, { at: Date.now(), value });
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  peek<T>(key: string): T | undefined {
    return this.values.get(key)?.value as T | undefined;
  }

  ageMs(key: string): number | null {
    const hit = this.values.get(key);
    return hit ? Date.now() - hit.at : null;
  }

  /** Drop every key with this prefix (after a write, so the next read is fresh). */
  invalidate(prefix: string): void {
    for (const k of [...this.values.keys()]) if (k.startsWith(prefix)) this.values.delete(k);
  }
}
