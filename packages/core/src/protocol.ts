import type { DataflowProtocolMessage, GraphSnapshot } from './types';
import {
  DATAFLOW_PROTOCOL_CHANNEL,
  DATAFLOW_PROTOCOL_VERSION,
  DATAFLOW_WINDOW_KEY,
} from './types';

export type DataflowBridge = {
  getSnapshot: () => GraphSnapshot;
  subscribe: (listener: (snapshot: GraphSnapshot) => void) => () => void;
  selectNode: (nodeId: string | null) => void;
  protocolVersion: typeof DATAFLOW_PROTOCOL_VERSION;
};

export const isDataflowProtocolMessage = (
  value: unknown,
): value is DataflowProtocolMessage => {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as { channel?: unknown; type?: unknown };
  return message.channel === DATAFLOW_PROTOCOL_CHANNEL && typeof message.type === 'string';
};

export const createHelloMessage = (): DataflowProtocolMessage => ({
  channel: DATAFLOW_PROTOCOL_CHANNEL,
  type: 'hello',
  protocolVersion: DATAFLOW_PROTOCOL_VERSION,
});

/**
 * Strip non-structured-cloneable values (functions, DOM nodes, etc.) so
 * `window.postMessage` / extension bridges never throw DataCloneError.
 */
export const toTransferableSnapshot = (snapshot: GraphSnapshot): GraphSnapshot => {
  try {
    return structuredClone(snapshot);
  } catch {
    try {
      return JSON.parse(JSON.stringify(snapshot)) as GraphSnapshot;
    } catch {
      return {
        version: 1,
        updatedAt: snapshot.updatedAt,
        nodes: [],
        edges: [],
      };
    }
  }
};

export const createSnapshotMessage = (
  payload: GraphSnapshot,
): DataflowProtocolMessage => ({
  channel: DATAFLOW_PROTOCOL_CHANNEL,
  type: 'snapshot',
  payload: toTransferableSnapshot(payload),
});

export const attachWindowBridge = (bridge: DataflowBridge): void => {
  if (typeof window === 'undefined') {
    return;
  }
  (window as Window & { [DATAFLOW_WINDOW_KEY]?: DataflowBridge })[DATAFLOW_WINDOW_KEY] =
    bridge;
};

export const detachWindowBridge = (): void => {
  if (typeof window === 'undefined') {
    return;
  }
  delete (window as Window & { [DATAFLOW_WINDOW_KEY]?: DataflowBridge })[
    DATAFLOW_WINDOW_KEY
  ];
};

export {
  DATAFLOW_PROTOCOL_CHANNEL,
  DATAFLOW_PROTOCOL_VERSION,
  DATAFLOW_WINDOW_KEY,
};
