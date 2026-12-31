/**
 * A map that forgets what hasn't been used lately, for caches of things that
 * are drawn again and again. The last `size` entries used are always there, at
 * most twice as many are kept, and they are dropped in bulk, so that a use
 * costs no more than a lookup.
 */
export class RecentMap<K, V extends NonNullable<unknown>> {
  private recent = new Map<K, V>();
  private older = new Map<K, V>();

  constructor(private readonly size: number) {}

  get(key: K): V | undefined {
    const value = this.recent.get(key);
    if (value !== undefined) return value;
    const old = this.older.get(key);
    if (old !== undefined) this.set(key, old);
    return old;
  }

  set(key: K, value: V): void {
    if (this.recent.size >= this.size && !this.recent.has(key)) {
      this.older = this.recent;
      this.recent = new Map();
    }
    this.recent.set(key, value);
  }
}
