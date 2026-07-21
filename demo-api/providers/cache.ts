interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

export class TtlCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private sweeper: ReturnType<typeof setInterval>;

  constructor(private readonly defaultTtlMs: number = 60_000) {
    this.sweeper = setInterval(() => this.sweep(), defaultTtlMs * 2);
    this.sweeper.unref();
  }

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) { this.store.delete(key); return undefined; }
    return entry.data as T;
  }

  set<T>(key: string, data: T, ttlMs?: number): void {
    this.store.set(key, { data, expiresAt: Date.now() + (ttlMs ?? this.defaultTtlMs) });
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (now >= entry.expiresAt) this.store.delete(key);
    }
  }

  stop(): void { clearInterval(this.sweeper); }
}

export const quoteCache = new TtlCache(30_000);
export const candlesCache = new TtlCache(120_000);
export const profileCache = new TtlCache(86_400_000);
export const newsCache = new TtlCache(300_000);
export const earningsCache = new TtlCache(3_600_000);
