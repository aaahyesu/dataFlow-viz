import type { GraphStore } from '@dataflow-viz/core';

import { listRegisteredFibers } from '../fiber/fiber-registry';
import { getFiberId } from '../fiber/snapshot';
import { collectApiCacheEntries } from './api-cache';
import { syncRtkSourcesToStore } from './resolve';

/** Mirror RTK ∪ TanStack API caches into graph sources and link hook consumers. */
export const syncRtkFromFibers = (graphStore: GraphStore): void => {
  const fibers = listRegisteredFibers();
  if (fibers.length === 0) {
    return;
  }

  const queries = collectApiCacheEntries(fibers);
  if (queries.length === 0) {
    return;
  }

  const componentFibers = fibers.map((fiber) => ({
    id: getFiberId(fiber),
    fiber,
  }));

  syncRtkSourcesToStore(graphStore, queries, componentFibers);
};
