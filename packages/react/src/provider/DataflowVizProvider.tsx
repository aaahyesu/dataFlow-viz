import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  GraphStore,
  attachWindowBridge,
  createSnapshotMessage,
  detachWindowBridge,
  type DataflowAdapter,
  type DataflowBridge,
  type GraphSnapshot,
  type GraphStoreOptions,
} from '@dataflow-viz/core';

import { materializeFiberFocus } from '../fiber/from-dom';
import type { Fiber } from '../fiber/types';
import { captureFiberTree, type SnapshotOptions } from '../fiber/snapshot';
import { configureMatching, resetMatching, type MatchingOptions } from '../provenance/matching-config';
import { syncRtkFromFibers } from '../provenance/rtk-sync';
import { DataflowOverlay } from '../overlay/DataflowOverlay';

export type DataflowVizProviderProps = {
  children: ReactNode;
  enabled?: boolean;
  adapters?: DataflowAdapter[];
  snapshotIntervalMs?: number;
  redactKeys?: string[];
  showOverlay?: boolean;
  storeOptions?: GraphStoreOptions;
  snapshotOptions?: SnapshotOptions;
  /** App-specific layout field / component names to exclude from pick matching. */
  matching?: MatchingOptions;
};

const patternsKey = (patterns?: RegExp[]): string =>
  (patterns ?? []).map((pattern) => `${pattern.source}/${pattern.flags}`).join('|');

type DataflowVizContextValue = {
  store: GraphStore;
  enabled: boolean;
  pinFiber: (fiber: Fiber | null) => void;
  getPinnedFiber: () => Fiber | null;
};

const DataflowVizContext = createContext<DataflowVizContextValue | null>(null);

export const useDataflowViz = (): DataflowVizContextValue => {
  const value = useContext(DataflowVizContext);
  if (!value) {
    throw new Error('useDataflowViz must be used within DataflowVizProvider');
  }
  return value;
};

export const DataflowVizProvider = ({
  children,
  /** Defaults to `true`. Pass `import.meta.env.DEV` / `process.env.NODE_ENV === 'development'` from the host. */
  enabled = true,
  adapters = [],
  snapshotIntervalMs = 1500,
  redactKeys,
  showOverlay = true,
  storeOptions,
  snapshotOptions,
  matching,
}: DataflowVizProviderProps) => {
  const store = useMemo(() => new GraphStore(storeOptions), []);
  const adaptersKey = adapters.map((adapter) => adapter.id).join('|');
  const adaptersRef = useRef(adapters);
  adaptersRef.current = adapters;
  const pinnedFiberRef = useRef<Fiber | null>(null);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [portalReady, setPortalReady] = useState(false);
  const capturingRef = useRef(false);

  const pinFiber = useCallback((fiber: Fiber | null) => {
    pinnedFiberRef.current = fiber;
  }, []);

  const getPinnedFiber = useCallback(() => pinnedFiberRef.current, []);

  useEffect(() => {
    setPortalReady(true);
  }, []);

  // Inline RegExp arrays get new identities every render; key on their sources instead.
  const matchingRef = useRef(matching);
  matchingRef.current = matching;
  const matchingKey = `${patternsKey(matching?.layoutFieldPatterns)}#${patternsKey(matching?.layoutComponentPatterns)}`;
  useEffect(() => {
    configureMatching(matchingRef.current);
    return () => resetMatching();
  }, [matchingKey]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }

    const stoppers = adaptersRef.current.map((adapter) =>
      adapter.start(store.createAdapterApi()),
    );

    const bridge: DataflowBridge = {
      protocolVersion: 1,
      getSnapshot: () => store.getSnapshot(),
      subscribe: (listener) => store.subscribe(listener),
      selectNode: () => {
        setOverlayOpen(true);
      },
    };
    attachWindowBridge(bridge);

    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) {
        return;
      }
      const data = event.data;
      if (!data || data.channel !== 'dataflow-viz') {
        return;
      }
      if (data.type === 'subscribe') {
        try {
          window.postMessage(createSnapshotMessage(store.getSnapshot()), '*');
        } catch (error) {
          console.warn('[dataflow-viz] snapshot postMessage failed', error);
        }
      }
      if (data.type === 'select-node') {
        setOverlayOpen(true);
      }
    };
    window.addEventListener('message', onMessage);

    const pushTree = () => {
      if (capturingRef.current) {
        return;
      }
      capturingRef.current = true;
      try {
        const tree = captureFiberTree({
          redactKeys,
          maxNodes: 1200,
          maxDepth: 40,
          ...snapshotOptions,
        });
        store.replaceRuntimeTree(tree);
        syncRtkFromFibers(store);
        if (pinnedFiberRef.current) {
          // Re-register focus chain after clearFiberRegistry() inside capture
          store.mergeRuntimeFocus(materializeFiberFocus(pinnedFiberRef.current));
        }
      } catch (error) {
        console.warn('[dataflow-viz] fiber snapshot failed', error);
      } finally {
        capturingRef.current = false;
      }
    };

    const timer = window.setInterval(pushTree, snapshotIntervalMs);
    const initial = window.setTimeout(pushTree, 300);

    const unsubscribe = store.subscribe((snapshot: GraphSnapshot) => {
      try {
        window.postMessage(createSnapshotMessage(snapshot), '*');
      } catch (error) {
        console.warn('[dataflow-viz] snapshot postMessage failed', error);
      }
    });

    return () => {
      window.clearInterval(timer);
      window.clearTimeout(initial);
      window.removeEventListener('message', onMessage);
      unsubscribe();
      for (const stop of stoppers) {
        stop();
      }
      detachWindowBridge();
    };
  }, [adaptersKey, enabled, redactKeys, snapshotIntervalMs, snapshotOptions, store]);

  const value = useMemo(
    () => ({
      store,
      enabled,
      pinFiber,
      getPinnedFiber,
    }),
    [store, enabled, pinFiber, getPinnedFiber],
  );

  if (!enabled) {
    return createElement(DataflowVizContext.Provider, { value }, children);
  }

  const overlay =
    showOverlay && portalReady
      ? createPortal(
          createElement(DataflowOverlay, {
            store,
            open: overlayOpen,
            onOpenChange: setOverlayOpen,
          }),
          document.body,
        )
      : null;

  return createElement(
    DataflowVizContext.Provider,
    { value },
    children,
    overlay,
  );
};
