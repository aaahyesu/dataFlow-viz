import {
  registerQueryClient,
  type AdapterApi,
  type DataflowAdapter,
  type SourceStatus,
} from '@dataflow-viz/core';

/**
 * Structural QueryClient shape.
 * Avoid importing TanStack's QueryClient class — duplicate installs
 * (host vs linked lib) make `#private` fields nominally incompatible.
 */
export type TanstackQueryClientLike = {
  getQueryCache: () => {
    getAll: () => ReadonlyArray<TanstackQueryLike>;
    subscribe: (listener: () => void) => () => void;
  };
  getMutationCache: () => {
    getAll: () => ReadonlyArray<TanstackMutationLike>;
    subscribe: (listener: () => void) => () => void;
  };
};

type TanstackQueryLike = {
  queryHash: string;
  queryKey: readonly unknown[];
  state: { status: string };
  isStale: () => boolean;
  getObserversCount: () => number;
};

type TanstackMutationLike = {
  mutationId: number;
  state: { status: string };
  options: { mutationKey?: readonly unknown[] };
};

export type TanstackAdapterOptions = {
  queryClient: TanstackQueryClientLike;
  id?: string;
  /** Include mutations (default true) */
  trackMutations?: boolean;
};

const keyLabel = (queryKey: readonly unknown[]): string => {
  try {
    return JSON.stringify(queryKey);
  } catch {
    return String(queryKey);
  }
};

const toStatus = (query: TanstackQueryLike): SourceStatus => {
  const status = query.state.status;
  if (status === 'pending') {
    return 'pending';
  }
  if (status === 'error') {
    return 'error';
  }
  if (query.isStale()) {
    return 'stale';
  }
  return 'success';
};

const querySourceId = (queryHash: string): string => `tq_query_${queryHash}`;
const mutationSourceId = (mutationId: number): string => `tq_mutation_${mutationId}`;

/**
 * Subscribes to a TanStack QueryClient and mirrors queries/mutations as source nodes.
 */
export const tanstackAdapter = (options: TanstackAdapterOptions): DataflowAdapter => {
  const id = options.id ?? 'tanstack-query';
  const trackMutations = options.trackMutations ?? true;

  return {
    id,
    start: (api: AdapterApi) => {
      const { queryClient } = options;
      const knownQueries = new Set<string>();
      const knownMutations = new Set<number>();

      const syncQuery = (query: TanstackQueryLike) => {
        const sourceId = querySourceId(query.queryHash);
        knownQueries.add(sourceId);
        api.upsertSource({
          id: sourceId,
          kind: 'query',
          label: keyLabel(query.queryKey),
          status: toStatus(query),
          meta: {
            queryHash: query.queryHash,
            observers: query.getObserversCount(),
          },
        });
      };

      const syncAllQueries = () => {
        const cache = queryClient.getQueryCache();
        const seen = new Set<string>();
        for (const query of cache.getAll()) {
          const sourceId = querySourceId(query.queryHash);
          seen.add(sourceId);
          syncQuery(query);
        }
        for (const sourceId of knownQueries) {
          if (!seen.has(sourceId)) {
            api.removeSource(sourceId);
            knownQueries.delete(sourceId);
          }
        }
      };

      const syncMutations = () => {
        if (!trackMutations) {
          return;
        }
        const cache = queryClient.getMutationCache();
        const seen = new Set<number>();
        for (const mutation of cache.getAll()) {
          seen.add(mutation.mutationId);
          knownMutations.add(mutation.mutationId);
          const status = mutation.state.status;
          api.upsertSource({
            id: mutationSourceId(mutation.mutationId),
            kind: 'mutation',
            label: mutation.options.mutationKey
              ? keyLabel(mutation.options.mutationKey)
              : `mutation#${mutation.mutationId}`,
            status:
              status === 'pending'
                ? 'pending'
                : status === 'error'
                  ? 'error'
                  : status === 'success'
                    ? 'success'
                    : 'idle',
          });
        }
        for (const mutationId of knownMutations) {
          if (!seen.has(mutationId)) {
            api.removeSource(mutationSourceId(mutationId));
            knownMutations.delete(mutationId);
          }
        }
      };

      syncAllQueries();
      syncMutations();

      // Expose client for value-trace data walk (RTK-equivalent API cache)
      const unregisterClient = registerQueryClient(queryClient);

      const unsubQuery = queryClient.getQueryCache().subscribe(() => {
        syncAllQueries();
      });
      const unsubMutation = trackMutations
        ? queryClient.getMutationCache().subscribe(() => {
            syncMutations();
          })
        : () => {};

      return () => {
        unsubQuery();
        unsubMutation();
        unregisterClient();
        for (const sourceId of knownQueries) {
          api.removeSource(sourceId);
        }
        for (const mutationId of knownMutations) {
          api.removeSource(mutationSourceId(mutationId));
        }
        knownQueries.clear();
        knownMutations.clear();
      };
    },
  };
};
