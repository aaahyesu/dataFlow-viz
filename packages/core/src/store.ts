import type {
  AdapterApi,
  ComponentNode,
  ContextNode,
  GraphEdge,
  GraphLayer,
  GraphListener,
  GraphNode,
  GraphSnapshot,
  PropEdge,
  PropKind,
  PropSummary,
  ProvidesEdge,
  ReadsEdge,
  RendersEdge,
  SourceNode,
} from './types';

const edgeId = (type: string, from: string, to: string, extra = ''): string =>
  `${type}:${from}->${to}${extra ? `:${extra}` : ''}`;

export type GraphStoreOptions = {
  defaultLayer?: GraphLayer;
};

export class GraphStore {
  private nodes = new Map<string, GraphNode>();
  private edges = new Map<string, GraphEdge>();
  private listeners = new Set<GraphListener>();
  private defaultLayer: GraphLayer;
  private revision = 0;
  private notifyScheduled = false;
  private cachedSnapshot: GraphSnapshot = {
    version: 1,
    updatedAt: 0,
    nodes: [],
    edges: [],
  };

  constructor(options: GraphStoreOptions = {}) {
    this.defaultLayer = options.defaultLayer ?? 'runtime';
  }

  /**
   * Do not call the listener synchronously — required by React useSyncExternalStore.
   */
  subscribe(listener: GraphListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Must return a stable reference until the store mutates (useSyncExternalStore).
   */
  getSnapshot(): GraphSnapshot {
    return this.cachedSnapshot;
  }

  private rebuildSnapshot(): GraphSnapshot {
    this.cachedSnapshot = {
      version: 1,
      updatedAt: Date.now(),
      nodes: Array.from(this.nodes.values()),
      edges: Array.from(this.edges.values()),
    };
    return this.cachedSnapshot;
  }

  clear(layer?: GraphLayer): void {
    if (!layer) {
      this.nodes.clear();
      this.edges.clear();
      this.scheduleNotify();
      return;
    }
    for (const [id, node] of this.nodes) {
      if (node.layer === layer) {
        this.nodes.delete(id);
      }
    }
    for (const [id, edge] of this.edges) {
      if (edge.layer === layer) {
        this.edges.delete(id);
      }
    }
    this.scheduleNotify();
  }

  /** Replace all runtime component/context nodes + structural edges in one pass */
  replaceRuntimeTree(input: {
    components: Omit<ComponentNode, 'type' | 'layer'>[];
    contexts?: Omit<ContextNode, 'type' | 'layer'>[];
    renders: Array<{ from: string; to: string }>;
    props: Array<{ from: string; to: string; path: string; kind: PropKind }>;
    provides?: Array<{ from: string; to: string }>;
    reads?: Array<{ from: string; to: string }>;
  }): void {
    for (const [id, node] of this.nodes) {
      if (node.layer !== 'runtime') {
        continue;
      }
      if (node.type === 'component' || node.type === 'context') {
        this.nodes.delete(id);
      }
    }
    for (const [id, edge] of this.edges) {
      if (edge.layer !== 'runtime') {
        continue;
      }
      if (edge.type === 'renders' || edge.type === 'prop' || edge.type === 'provides') {
        this.edges.delete(id);
        continue;
      }
      if (edge.type === 'reads') {
        const target = this.nodes.get(edge.to);
        if (!target || target.type !== 'source') {
          this.edges.delete(id);
        }
      }
    }

    for (const component of input.components) {
      this.nodes.set(component.id, {
        ...component,
        type: 'component',
        layer: 'runtime',
      });
    }
    for (const context of input.contexts ?? []) {
      this.nodes.set(context.id, {
        ...context,
        type: 'context',
        layer: 'runtime',
      });
    }
    for (const edge of input.renders) {
      const id = edgeId('renders', edge.from, edge.to);
      const next: RendersEdge = {
        type: 'renders',
        id,
        from: edge.from,
        to: edge.to,
        layer: 'runtime',
      };
      this.edges.set(id, next);
    }
    for (const edge of input.props) {
      const id = edgeId('prop', edge.from, edge.to, edge.path);
      const next: PropEdge = {
        type: 'prop',
        id,
        from: edge.from,
        to: edge.to,
        path: edge.path,
        kind: edge.kind,
        layer: 'runtime',
      };
      this.edges.set(id, next);
    }
    for (const edge of input.provides ?? []) {
      const id = edgeId('provides', edge.from, edge.to);
      const next: ProvidesEdge = {
        type: 'provides',
        id,
        from: edge.from,
        to: edge.to,
        layer: 'runtime',
      };
      this.edges.set(id, next);
    }
    for (const edge of input.reads ?? []) {
      const id = edgeId('reads', edge.from, edge.to);
      const next: ReadsEdge = {
        type: 'reads',
        id,
        from: edge.from,
        to: edge.to,
        layer: 'runtime',
      };
      this.edges.set(id, next);
    }

    this.scheduleNotify();
  }

  /**
   * Merge a focused fiber materialization without wiping the current tree.
   * Used by element picker so the selected component exists even if truncated.
   */
  mergeRuntimeFocus(input: {
    components: Omit<ComponentNode, 'type' | 'layer'>[];
    renders: Array<{ from: string; to: string }>;
    props: Array<{ from: string; to: string; path: string; kind: PropKind }>;
  }): void {
    for (const component of input.components) {
      this.nodes.set(component.id, {
        ...component,
        type: 'component',
        layer: 'runtime',
      });
    }
    for (const edge of input.renders) {
      const id = edgeId('renders', edge.from, edge.to);
      this.edges.set(id, {
        type: 'renders',
        id,
        from: edge.from,
        to: edge.to,
        layer: 'runtime',
      });
    }
    for (const edge of input.props) {
      const id = edgeId('prop', edge.from, edge.to, edge.path);
      this.edges.set(id, {
        type: 'prop',
        id,
        from: edge.from,
        to: edge.to,
        path: edge.path,
        kind: edge.kind,
        layer: 'runtime',
      });
    }
    this.scheduleNotify();
  }

  upsertSource(
    node: Omit<SourceNode, 'type' | 'layer'> & { layer?: GraphLayer },
  ): void {
    const layer = node.layer ?? this.defaultLayer;
    const existing = this.nodes.get(node.id);
    const sanitizeMeta = (
      meta: SourceNode['meta'] | undefined,
    ): SourceNode['meta'] | undefined => {
      if (!meta) {
        return undefined;
      }
      const out: NonNullable<SourceNode['meta']> = {};
      for (const [key, value] of Object.entries(meta)) {
        const valueType = typeof value;
        if (
          value === null ||
          valueType === 'string' ||
          valueType === 'number' ||
          valueType === 'boolean'
        ) {
          out[key] = value as string | number | boolean | null;
        }
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const next: SourceNode = {
      type: 'source',
      id: node.id,
      kind: node.kind,
      label: typeof node.label === 'string' ? node.label : String(node.label),
      layer,
      status: node.status,
      updatedAt: node.updatedAt ?? Date.now(),
      meta: sanitizeMeta(node.meta),
    };
    if (existing?.type === 'source') {
      next.meta = sanitizeMeta({ ...existing.meta, ...node.meta });
      next.status = node.status ?? existing.status;
    }
    this.nodes.set(node.id, next);
    this.scheduleNotify();
  }

  removeSource(id: string): void {
    const node = this.nodes.get(id);
    if (!node || node.type !== 'source') {
      return;
    }
    this.nodes.delete(id);
    for (const [edgeIdKey, edge] of this.edges) {
      if (edge.from === id || edge.to === id) {
        this.edges.delete(edgeIdKey);
      }
    }
    this.scheduleNotify();
  }

  linkComponentToSource(componentId: string, sourceId: string): void {
    const id = edgeId('reads', componentId, sourceId);
    const next: ReadsEdge = {
      type: 'reads',
      id,
      from: componentId,
      to: sourceId,
      layer: 'runtime',
    };
    this.edges.set(id, next);
    this.scheduleNotify();
  }

  unlinkComponentFromSource(componentId: string, sourceId: string): void {
    const id = edgeId('reads', componentId, sourceId);
    this.edges.delete(id);
    this.scheduleNotify();
  }

  createAdapterApi(): AdapterApi {
    return {
      upsertSource: (node) => this.upsertSource(node),
      removeSource: (id) => this.removeSource(id),
      linkComponentToSource: (componentId, sourceId) =>
        this.linkComponentToSource(componentId, sourceId),
      unlinkComponentFromSource: (componentId, sourceId) =>
        this.unlinkComponentFromSource(componentId, sourceId),
      getSnapshot: () => this.getSnapshot(),
    };
  }

  getRevision(): number {
    return this.revision;
  }

  private scheduleNotify(): void {
    this.revision += 1;
    if (this.notifyScheduled) {
      return;
    }
    this.notifyScheduled = true;
    queueMicrotask(() => {
      this.notifyScheduled = false;
      const snapshot = this.rebuildSnapshot();
      for (const listener of this.listeners) {
        try {
          listener(snapshot);
        } catch (error) {
          console.warn('[dataflow-viz] graph listener failed', error);
        }
      }
    });
  }
}

export const summarizeProp = (value: unknown, path = ''): PropSummary => {
  if (value === null) {
    return { kind: 'value', typeLabel: 'null', preview: 'null' };
  }
  if (value === undefined) {
    return { kind: 'value', typeLabel: 'undefined', preview: 'undefined' };
  }
  if (typeof value === 'function') {
    return {
      kind: 'callback',
      typeLabel: 'function',
      refId: getRefId(value),
      preview: value.name || 'anonymous',
    };
  }
  if (Array.isArray(value)) {
    return {
      kind: 'value',
      typeLabel: 'array',
      refId: getRefId(value),
      preview: `Array(${value.length})`,
    };
  }
  if (typeof value === 'object') {
    let keys: string[] = [];
    try {
      keys = Object.keys(value as object);
    } catch {
      return { kind: 'unknown', typeLabel: 'object', preview: '[unreadable]' };
    }
    const isBag =
      path === 'states' ||
      path === 'events' ||
      keys.length > 3 ||
      keys.some((key) => typeof (value as Record<string, unknown>)[key] === 'object');
    return {
      kind: isBag ? 'bag' : 'value',
      typeLabel: (value as object).constructor?.name || 'object',
      refId: getRefId(value),
      bagKeys: isBag ? keys.slice(0, 20) : undefined,
      preview: `{${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', …' : ''}}`,
    };
  }
  if (typeof value === 'string') {
    const preview = value.length > 40 ? `${value.slice(0, 40)}…` : value;
    return { kind: 'value', typeLabel: 'string', preview };
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return { kind: 'value', typeLabel: typeof value, preview: String(value) };
  }
  if (typeof value === 'symbol') {
    return { kind: 'value', typeLabel: 'symbol', preview: value.toString() };
  }
  return { kind: 'unknown', typeLabel: typeof value };
};

const refIds = new WeakMap<object, string>();
let refSeq = 0;

export const getRefId = (value: object): string => {
  const existing = refIds.get(value);
  if (existing) {
    return existing;
  }
  refSeq += 1;
  const id = `ref_${refSeq}`;
  refIds.set(value, id);
  return id;
};
