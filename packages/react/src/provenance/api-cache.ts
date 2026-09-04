import { listRegisteredFibers } from '../fiber/fiber-registry';
import type { Fiber } from '../fiber/types';
import {
  collectRtkQueries,
  findReduxStore,
  findReduxStoreFromFibers,
  type RtkQueryEntry,
} from './rtk';
import { collectAllTanstackCaches } from './tanstack';
import { isWeakDictionaryDomMatch } from './api-quality';

/**
 * Unified API cache entries: RTK Query slices ∪ TanStack QueryClient cache.
 * Both use RtkQueryEntry shape so resolve/value-trace stay shared.
 */
export const collectApiCacheEntries = (fibers?: Fiber[]): RtkQueryEntry[] => {
  const list = fibers ?? listRegisteredFibers();
  const byKey = new Map<string, RtkQueryEntry>();

  const pushAll = (entries: RtkQueryEntry[]) => {
    for (const entry of entries) {
      byKey.set(`${entry.reducerPath}:${entry.cacheKey}`, entry);
    }
  };

  const store =
    findReduxStoreFromFibers(list) ?? (list[0] ? findReduxStore(list[0]) : null);
  if (store) {
    pushAll(collectRtkQueries(store.getState()));
  }

  pushAll(collectAllTanstackCaches(list));

  return Array.from(byKey.values());
};

export const formatApiCacheLabel = (entry: RtkQueryEntry): string => {
  const status =
    entry.status && entry.status !== 'fulfilled' && entry.status !== 'success'
      ? ` · ${entry.status}`
      : '';
  const source =
    entry.reducerPath === 'tanstack-mutation'
      ? ' · tanstack mutation'
      : entry.reducerPath === 'tanstack'
        ? ' · tanstack'
        : '';
  return `${entry.endpointName}${status}${source}`;
};

/** Filter weak dictionary cache matches before presenting as API source. */
export const filterApiCacheDomHit = (
  entry: RtkQueryEntry,
  needle: string,
  score: number,
  quality?: string,
  relatedFields?: Array<{ path: string; score: number; role?: string; value?: string | number }>,
): boolean => !isWeakDictionaryDomMatch(entry, needle, score, quality, relatedFields);
