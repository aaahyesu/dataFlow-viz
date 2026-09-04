import {
  findHttpCallForMutation,
  formatHttpCallEndpoint,
  listRegisteredQueryClients,
} from '@dataflow-viz/core';

import { ContextProvider, type Fiber } from '../fiber/types';
import type { RtkQueryEntry } from './rtk';

type QueryCacheEntryLike = {
  queryHash?: string;
  queryKey?: unknown;
  state?: { data?: unknown; status?: string };
};

type MutationCacheEntryLike = {
  mutationId: number;
  state?: { data?: unknown; variables?: unknown; status?: string };
  options?: {
    mutationKey?: unknown;
    mutationFn?: { name?: string };
    meta?: Record<string, unknown>;
  };
};

type QueryClientLike = {
  getQueryCache: () => { getAll: () => QueryCacheEntryLike[] };
  getMutationCache?: () => { getAll: () => MutationCacheEntryLike[] };
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isQueryClientLike = (value: unknown): value is QueryClientLike => {
  if (!isPlainObject(value)) {
    return false;
  }
  return typeof (value as { getQueryCache?: unknown }).getQueryCache === 'function';
};

const tryQueryClient = (candidate: unknown): QueryClientLike | null => {
  if (isQueryClientLike(candidate)) {
    return candidate;
  }
  if (isPlainObject(candidate) && 'client' in candidate) {
    return tryQueryClient((candidate as { client?: unknown }).client);
  }
  return null;
};

/** Readable endpoint label from TanStack queryKey (e.g. catalog/search). */
export const formatTanstackEndpointName = (queryKey: unknown): string => {
  if (Array.isArray(queryKey)) {
    const parts = queryKey
      .filter((item) => typeof item === 'string' || typeof item === 'number')
      .map(String)
      .slice(0, 4);
    if (parts.length > 0) {
      return parts.join('/');
    }
  }
  if (typeof queryKey === 'string') {
    return queryKey;
  }
  try {
    return JSON.stringify(queryKey).slice(0, 80);
  } catch {
    return 'tanstack-query';
  }
};

/** Request body / args often live as last object in queryKey. */
export const extractTanstackArgs = (queryKey: unknown): unknown => {
  if (!Array.isArray(queryKey)) {
    return queryKey;
  }
  for (let index = queryKey.length - 1; index >= 0; index -= 1) {
    const item = queryKey[index];
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return item;
    }
  }
  return queryKey;
};

export const collectTanstackQueries = (client: QueryClientLike): RtkQueryEntry[] => {
  const entries: RtkQueryEntry[] = [];
  let queries: QueryCacheEntryLike[] = [];
  try {
    queries = client.getQueryCache().getAll();
  } catch {
    return [];
  }

  for (const query of queries) {
    const data = query.state?.data;
    if (data == null) {
      continue;
    }
    const queryKey = query.queryKey;
    const cacheKey =
      typeof query.queryHash === 'string'
        ? query.queryHash
        : formatTanstackEndpointName(queryKey);
    entries.push({
      reducerPath: 'tanstack',
      cacheKey,
      endpointName: formatTanstackEndpointName(queryKey),
      status: typeof query.state?.status === 'string' ? query.state.status : undefined,
      data,
      originalArgs: extractTanstackArgs(queryKey),
    });
  }
  return entries;
};

export const findQueryClient = (fiber: Fiber | null): QueryClientLike | null => {
  let current = fiber;
  const guard = new Set<Fiber>();
  while (current && !guard.has(current)) {
    guard.add(current);
    if (current.tag === ContextProvider) {
      const hit = tryQueryClient(current.memoizedProps?.value);
      if (hit) {
        return hit;
      }
      const clientProp = current.memoizedProps?.client;
      if (clientProp) {
        const fromProp = tryQueryClient(clientProp);
        if (fromProp) {
          return fromProp;
        }
      }
    }
    current = current.return;
  }
  return null;
};

export const findQueryClientFromFibers = (fibers: Fiber[]): QueryClientLike | null => {
  for (const fiber of fibers) {
    const hit = findQueryClient(fiber);
    if (hit) {
      return hit;
    }
  }
  return null;
};

export const collectTanstackMutations = (client: QueryClientLike): RtkQueryEntry[] => {
  const entries: RtkQueryEntry[] = [];
  if (!client.getMutationCache) {
    return entries;
  }
  let mutations: MutationCacheEntryLike[] = [];
  try {
    mutations = client.getMutationCache().getAll();
  } catch {
    return [];
  }

  for (const mutation of mutations) {
    const data = mutation.state?.data;
    if (data == null) {
      continue;
    }
    const status = mutation.state?.status;
    if (status && status !== 'success' && status !== 'idle') {
      continue;
    }
    const mutationKey = mutation.options?.mutationKey;
    const meta = mutation.options?.meta;
    const metaLabel =
      typeof meta?.endpointName === 'string'
        ? meta.endpointName
        : typeof meta?.label === 'string'
          ? meta.label
          : typeof meta?.name === 'string'
            ? meta.name
            : undefined;
    const fnName = mutation.options?.mutationFn?.name;
    const namedFn =
      fnName && fnName !== 'mutationFn' && !fnName.startsWith('bound ') ? fnName : undefined;
    const variables = mutation.state?.variables ?? extractTanstackArgs(mutationKey);
    // Host-agnostic: prefer real HTTP path from fetch registry over TanStack keys.
    const httpCall = findHttpCallForMutation(variables, { data });
    const httpLabel = httpCall ? formatHttpCallEndpoint(httpCall) : undefined;
    const endpointName = formatTanstackEndpointName(
      httpLabel ?? metaLabel ?? mutationKey ?? namedFn ?? `mutation_${mutation.mutationId}`,
    );
    entries.push({
      reducerPath: 'tanstack-mutation',
      cacheKey: `mutation_${mutation.mutationId}`,
      endpointName,
      status: typeof status === 'string' ? status : undefined,
      data,
      originalArgs: variables,
    });
  }

  return entries;
};

/**
 * Collect TanStack queries + successful mutations from registry + fiber discovery.
 */
export const collectAllTanstackCaches = (fibers: Fiber[]): RtkQueryEntry[] => {
  const byKey = new Map<string, RtkQueryEntry>();

  const pushAll = (list: RtkQueryEntry[]) => {
    for (const entry of list) {
      byKey.set(`${entry.reducerPath}:${entry.cacheKey}`, entry);
    }
  };

  for (const client of listRegisteredQueryClients()) {
    const typed = client as QueryClientLike;
    pushAll(collectTanstackQueries(typed));
    pushAll(collectTanstackMutations(typed));
  }

  const fromFiber = findQueryClientFromFibers(fibers);
  if (fromFiber) {
    pushAll(collectTanstackQueries(fromFiber));
    pushAll(collectTanstackMutations(fromFiber));
  }

  return Array.from(byKey.values());
};

/**
 * @deprecated Use collectAllTanstackCaches
 */
export const collectAllTanstackQueries = collectAllTanstackCaches;
