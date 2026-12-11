import type { EffectiveAccessData } from './accessContext';

/**
 * In-process cache of resolved permissions, keyed by user id AND perm_version.
 *
 * Correctness does not depend on the cache: every change that affects a user's access bumps
 * users.perm_version (see permissionVersion.ts), which the authenticate middleware reads from the
 * database on every request. A cached entry with an older version is simply ignored, so this
 * stays correct even with several API instances, each holding its own cache.
 */
const MAX_ENTRIES = 5_000;
const TTL_MS = 10 * 60 * 1000;

interface Entry {
  data: EffectiveAccessData;
  expiresAt: number;
}

const cache = new Map<string, Entry>();

export const permissionCache = {
  get(userId: string, permVersion: number): EffectiveAccessData | null {
    const entry = cache.get(userId);
    if (!entry) return null;
    if (entry.data.permVersion !== permVersion || entry.expiresAt < Date.now()) {
      cache.delete(userId);
      return null;
    }
    // Refresh recency (Map keeps insertion order -> simple LRU).
    cache.delete(userId);
    cache.set(userId, entry);
    return entry.data;
  },

  set(data: EffectiveAccessData): void {
    cache.delete(data.userId);
    cache.set(data.userId, { data, expiresAt: Date.now() + TTL_MS });
    while (cache.size > MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  },

  invalidateUser(userId: string): void {
    cache.delete(userId);
  },

  invalidateUsers(userIds: string[]): void {
    for (const id of userIds) cache.delete(id);
  },

  clear(): void {
    cache.clear();
  },

  size(): number {
    return cache.size;
  },
};
