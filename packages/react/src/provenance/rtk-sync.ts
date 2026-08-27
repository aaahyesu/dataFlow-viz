import type { GraphStore } from '@dataflow-viz/core';

import { listRegisteredFibers } from '../fiber/fiber-registry';
import { getFiberId } from '../fiber/snapshot';
import { collectRtkQueries, findReduxStoreFromFibers } from './rtk';
import { syncRtkSourcesToStore } from './resolve';

/** Mirror RTK Query cache into graph sources and link active hook consumers. */
export const syncRtkFromFibers = (graphStore: GraphStore): void => {
  const fibers = listRegisteredFibers();
  if (fibers.length === 0) {
    return;
  }

  const store = findReduxStoreFromFibers(fibers);
  if (!store) {
    return;
  }

  const queries = collectRtkQueries(store.getState());
  if (queries.length === 0) {
    return;
  }

  const componentFibers = fibers.map((fiber) => ({
    id: getFiberId(fiber),
    fiber,
  }));

  syncRtkSourcesToStore(graphStore, queries, componentFibers);
};
