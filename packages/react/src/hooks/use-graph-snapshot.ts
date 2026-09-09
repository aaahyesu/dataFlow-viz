import { useSyncExternalStore } from 'react';
import type { GraphSnapshot, GraphStore } from '@dataflow-viz/core';

export const useGraphSnapshot = (store: GraphStore): GraphSnapshot => {
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(() => onStoreChange()),
    () => store.getSnapshot(),
    () => store.getSnapshot(),
  );
};
