import {
  findHttpPathForQuery,
  formatHttpCallEndpoint,
  listRecentHttpCalls,
  type RecentHttpCall,
} from '@dataflow-viz/core';

import { listRegisteredFibers } from '../fiber/fiber-registry';
import type { Fiber } from '../fiber/types';
import {
  collectAncestorHookEntries,
  collectRtkQueries,
  findReduxStore,
  findReduxStoreFromFibers,
  findReduxStoreFromRoots,
  getRememberedReduxStore,
  rememberReduxStore,
  type RtkQueryEntry,
} from './rtk';
import { collectAllTanstackCaches } from './tanstack';
import { isWeakDictionaryDomMatch } from './api-quality';

const tryParseJson = (raw: string | undefined): unknown => {
  if (!raw) {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/** Recent window.fetch / XHR responses → cache-shaped entries for text / DTO matching. */
export const collectHttpFetchEntries = (): RtkQueryEntry[] => {
  const entries: RtkQueryEntry[] = [];
  const recent = listRecentHttpCalls();
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const call = recent[index];
    if (!call?.responseBody) {
      continue;
    }
    const data = tryParseJson(call.responseBody);
    if (data == null) {
      continue;
    }
    const path = call.path && call.path !== '/' ? call.path : formatHttpCallEndpoint(call);
    entries.push({
      reducerPath: 'http-fetch',
      cacheKey: `http_${call.method}_${call.path}_${call.at}`,
      // Prefer full REST path for inspect UI (/api/coupons/list)
      endpointName: path,
      status: 'success',
      data,
      originalArgs: call.body ? tryParseJson(call.body) ?? call.body : undefined,
    });
  }
  return entries;
};

/**
 * Unified API cache entries: RTK Query slices ∪ TanStack QueryClient cache
 * ∪ ancestor fiber hook payloads ∪ recent fetch responses.
 */
export const collectApiCacheEntries = (
  fibers?: Fiber[],
  seedFiber?: Fiber | null,
): RtkQueryEntry[] => {
  const list = fibers ?? listRegisteredFibers();
  const byKey = new Map<string, RtkQueryEntry>();

  const pushAll = (entries: RtkQueryEntry[]) => {
    for (const entry of entries) {
      byKey.set(`${entry.reducerPath}:${entry.cacheKey}`, entry);
    }
  };

  const store =
    (seedFiber ? findReduxStore(seedFiber) : null) ??
    findReduxStoreFromFibers(list) ??
    (list[0] ? findReduxStore(list[0]) : null) ??
    findReduxStoreFromRoots() ??
    getRememberedReduxStore();
  if (store) {
    rememberReduxStore(store);
    pushAll(collectRtkQueries(store.getState()));
  }

  pushAll(collectAllTanstackCaches(list));
  pushAll(collectHttpFetchEntries());

  // Always merge ancestor hook data from the pick owner — mapped DTOs often
  // live under a list container that still holds the query result in hooks.
  if (seedFiber) {
    pushAll(collectAncestorHookEntries(seedFiber));
  }

  // Also harvest fibers that declare *Query hooks (seed may be a leaf card).
  let queryFiberHits = 0;
  for (const fiber of list) {
    const types = fiber._debugHookTypes ?? [];
    if (!types.some((item) => /Query|InfiniteQuery/i.test(item))) {
      continue;
    }
    pushAll(collectAncestorHookEntries(fiber));
    queryFiberHits += 1;
    if (queryFiberHits >= 60) {
      break;
    }
  }

  if (!seedFiber && queryFiberHits === 0) {
    for (const fiber of list.slice(0, 80)) {
      pushAll(collectAncestorHookEntries(fiber));
      if (byKey.size > 120) {
        break;
      }
    }
  }

  return Array.from(byKey.values());
};

export const formatApiCacheLabel = (entry: RtkQueryEntry): string => {
  const display = resolveApiEndpointDisplay(entry);
  const status =
    entry.status && entry.status !== 'fulfilled' && entry.status !== 'success'
      ? ` · ${entry.status}`
      : '';
  const source =
    entry.reducerPath === 'tanstack-mutation'
      ? ' · tanstack mutation'
      : entry.reducerPath === 'tanstack'
        ? ' · tanstack'
        : entry.reducerPath === 'fiber-hook'
          ? ' · hook'
          : entry.reducerPath === 'http-fetch'
            ? ''
            : '';
  return `${display}${status}${source}`;
};

/**
 * Prefer REST path (/api/coupons/list) over RTK hook id
 * (getCouponsList) for inspect / share UI.
 */
export const resolveApiEndpointDisplay = (entry: RtkQueryEntry): string => {
  if (entry.endpointName.startsWith('/')) {
    return entry.endpointName;
  }
  const fromHttp = findHttpPathForQuery({
    data: entry.data,
    endpointName: entry.endpointName,
    originalArgs: entry.originalArgs,
  });
  if (fromHttp) {
    return fromHttp;
  }
  return entry.endpointName;
};

/** Filter weak dictionary cache matches before presenting as API source. */
export const filterApiCacheDomHit = (
  entry: RtkQueryEntry,
  needle: string,
  score: number,
  quality?: string,
  relatedFields?: Array<{ path: string; score: number; role?: string; value?: string | number }>,
): boolean => !isWeakDictionaryDomMatch(entry, needle, score, quality, relatedFields);
