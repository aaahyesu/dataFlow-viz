/** Graph layer: runtime mount tree vs optional static enrichment */
export type GraphLayer = 'runtime' | 'static';

export type PropKind = 'value' | 'callback' | 'bag' | 'unknown';

export type PropSummary = {
  kind: PropKind;
  /** typeof / constructor hint */
  typeLabel: string;
  /** Stable id for reference equality across fibers */
  refId?: string;
  /** Nested bag keys when kind === 'bag' */
  bagKeys?: string[];
  /** Truncated preview; never full payloads */
  preview?: string;
};

export type SourceKind = 'query' | 'mutation' | 'fetch' | 'store' | 'custom';

export type SourceStatus =
  | 'idle'
  | 'pending'
  | 'success'
  | 'error'
  | 'stale'
  | (string & {});

export type ComponentNode = {
  type: 'component';
  id: string;
  name: string;
  layer: GraphLayer;
  propsSummary: Record<string, PropSummary>;
  fileName?: string;
  hookTypes?: string[];
  depth?: number;
};

export type SourceNode = {
  type: 'source';
  id: string;
  kind: SourceKind;
  label: string;
  layer: GraphLayer;
  status?: SourceStatus;
  updatedAt?: number;
  meta?: Record<string, string | number | boolean | null>;
};

export type ContextNode = {
  type: 'context';
  id: string;
  name: string;
  layer: GraphLayer;
};

export type GraphNode = ComponentNode | SourceNode | ContextNode;

export type RendersEdge = {
  type: 'renders';
  id: string;
  from: string;
  to: string;
  layer: GraphLayer;
};

export type PropEdge = {
  type: 'prop';
  id: string;
  from: string;
  to: string;
  path: string;
  kind: PropKind;
  layer: GraphLayer;
};

export type ReadsEdge = {
  type: 'reads';
  id: string;
  from: string;
  to: string;
  layer: GraphLayer;
};

export type ProvidesEdge = {
  type: 'provides';
  id: string;
  from: string;
  to: string;
  layer: GraphLayer;
};

export type GraphEdge = RendersEdge | PropEdge | ReadsEdge | ProvidesEdge;

export type GraphSnapshot = {
  version: 1;
  updatedAt: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
};

export type GraphListener = (snapshot: GraphSnapshot) => void;

export type AdapterApi = {
  upsertSource: (node: Omit<SourceNode, 'type' | 'layer'> & { layer?: GraphLayer }) => void;
  removeSource: (id: string) => void;
  linkComponentToSource: (componentId: string, sourceId: string) => void;
  unlinkComponentFromSource: (componentId: string, sourceId: string) => void;
  getSnapshot: () => GraphSnapshot;
};

export type DataflowAdapter = {
  id: string;
  start: (api: AdapterApi) => () => void;
};

/** postMessage / extension bridge protocol */
export type DataflowProtocolMessage =
  | { channel: 'dataflow-viz'; type: 'hello'; protocolVersion: 1 }
  | { channel: 'dataflow-viz'; type: 'subscribe' }
  | { channel: 'dataflow-viz'; type: 'unsubscribe' }
  | { channel: 'dataflow-viz'; type: 'snapshot'; payload: GraphSnapshot }
  | { channel: 'dataflow-viz'; type: 'select-node'; nodeId: string | null };

export const DATAFLOW_PROTOCOL_CHANNEL = 'dataflow-viz' as const;
export const DATAFLOW_PROTOCOL_VERSION = 1 as const;
export const DATAFLOW_WINDOW_KEY = '__DATAFLOW_VIZ__' as const;
