import type {
  ComponentNode,
  ContextNode,
  GraphSnapshot,
  PropEdge,
  SourceNode,
} from '@dataflow-viz/core';

import { matchesLayoutComponentOption } from '../provenance/matching-config';
import { resolvePropSources, type ResolvedPropSource } from '../provenance/resolve';

export type FlowHop =
  | {
      kind: 'source';
      id: string;
      label: string;
      sourceKind: SourceNode['kind'];
      status?: string;
      viaComponentId?: string;
      viaComponentName?: string;
    }
  | {
      kind: 'context';
      id: string;
      label: string;
      viaComponentId?: string;
      viaComponentName?: string;
    }
  | {
      kind: 'component';
      id: string;
      label: string;
      fileName?: string;
    };

export type PropLineage = {
  /** Final prop path as received by the selected component */
  incomingPath: string;
  incomingKind: PropEdge['kind'];
  /** Upstream hops: source/context/component → … → selected */
  hops: FlowHop[];
  /** Human readable chain */
  summary: string;
};

export type { ResolvedPropSource } from '../provenance/resolve';

export type InboundFlow = {
  selected: ComponentNode;
  /** Resolved API / store / context sources per prop */
  propSources: ResolvedPropSource[];
  /** Prop lineages into this component */
  propLineages: PropLineage[];
  /** Direct + ancestor source reads */
  sources: Array<{
    source: SourceNode;
    readerId: string;
    readerName: string;
    distance: number;
  }>;
  /** Direct + ancestor context reads */
  contexts: Array<{
    context: ContextNode;
    readerId: string;
    readerName: string;
    distance: number;
  }>;
  /** Hooks reported on the fiber */
  hookTypes: string[];
};

export type OutboundFlow = {
  source: SourceNode;
  consumers: Array<{
    componentId: string;
    componentName: string;
    /** descendants that may receive data via props from the reader */
    downstream: Array<{ id: string; name: string; viaPath?: string }>;
  }>;
};

type TreeLike = {
  byId: Map<string, ComponentNode>;
  parent: Map<string, string>;
  children: Map<string, string[]>;
  nameById: Map<string, string>;
};

/** React / Next / antd / motion 등 앱 데이터와 무관한 context */
export const isFrameworkContextName = (name: string): boolean => {
  const value = name.trim();
  if (!value || value === 'Context') {
    return true;
  }
  return (
    /^(Router|ReactRedux|Redux|Motion|ConfigProvider|Theme|HeadManager|Pathname|PathParams|SearchParams|Navigation|AppRouter|Intl|I18n|QueryClient|Hydration|Presence|LayoutRouter|TemplateContext|GlobalLayout|ImageConfig|Html|Head|StyleRegistry|Antd|CssVars|Emotion|Styled|Portal|IdContext|DisabledContext|SizeContext|FormProvider|FieldContext|MenuContext|TabsContext|Dropdown|Tooltip|Popover|Modal|Drawer|Spin|Alert|Notification|Message|AppContext|AppInsights|Floating|Dialog|PopUp|Auth(?!User)|GlobalNav|SiteHeader|NavBar|GoogleAnalytics|DataCollection|SearchHistory|SideEffect|NoSSR)/i.test(
      value,
    ) || matchesLayoutComponentOption(value)
  );
};

/** 비즈니스 데이터 context로 볼 만한 이름 */
export const isAppDataContextName = (name: string): boolean => {
  if (isFrameworkContextName(name)) {
    return false;
  }
  return /(Detail|Package|Hotel|Product|Cart|Booking|Reservation|User|Session|Search|Schedule|Payment|Order)/i.test(
    name,
  );
};

/** Props that appear on many framework providers — never relay without a prop edge */
export const isAmbiguousRelayPropName = (propName: string): boolean =>
  propName === 'value' || propName === 'children' || propName === 'data';

const getAncestors = (id: string, parent: Map<string, string>): string[] => {
  const list: string[] = [];
  let current: string | undefined = id;
  const guard = new Set<string>();
  while (current && !guard.has(current)) {
    guard.add(current);
    list.push(current);
    current = parent.get(current);
  }
  return list;
};

const incomingPropEdges = (snapshot: GraphSnapshot, componentId: string): PropEdge[] =>
  snapshot.edges.filter(
    (edge): edge is PropEdge => edge.type === 'prop' && edge.to === componentId,
  );

const outgoingPropEdges = (snapshot: GraphSnapshot, componentId: string): PropEdge[] =>
  snapshot.edges.filter(
    (edge): edge is PropEdge => edge.type === 'prop' && edge.from === componentId,
  );

/**
 * Walk prop edges upward from an incoming edge, building a lineage into `selectedId`.
 */
const buildPropLineage = (
  edge: PropEdge,
  selectedId: string,
  snapshot: GraphSnapshot,
  tree: TreeLike,
): PropLineage => {
  const hops: FlowHop[] = [];
  const guard = new Set<string>();

  let cursorFrom = edge.from;
  let cursorPath = edge.path;
  let safety = 0;

  // Walk upstream: find prop edges into the current parent that likely feed this path
  while (cursorFrom && safety < 12 && !guard.has(`${cursorFrom}:${cursorPath}`)) {
    guard.add(`${cursorFrom}:${cursorPath}`);
    safety += 1;

    const component = tree.byId.get(cursorFrom);
    hops.unshift({
      kind: 'component',
      id: cursorFrom,
      label: component?.name ?? tree.nameById.get(cursorFrom) ?? cursorFrom,
      fileName: component?.fileName,
    });

    // Attach only API/sources read by this hop — skip framework contexts (noise)
    for (const read of snapshot.edges) {
      if (read.type !== 'reads' || read.from !== cursorFrom) {
        continue;
      }
      const target = snapshot.nodes.find((node) => node.id === read.to);
      if (!target || target.type !== 'source') {
        continue;
      }
      hops.unshift({
        kind: 'source',
        id: target.id,
        label: target.label,
        sourceKind: target.kind,
        status: target.status,
        viaComponentId: cursorFrom,
        viaComponentName: component?.name,
      });
    }

    const leafKey = cursorPath.includes('→')
      ? cursorPath.split('→').pop()!.trim()
      : cursorPath.split('.').pop()!.trim();

    const upstream = incomingPropEdges(snapshot, cursorFrom).find((candidate) => {
      if (candidate.path === cursorPath) {
        return true;
      }
      if (candidate.path.endsWith(`.${leafKey}`) || candidate.path.endsWith(`→${leafKey}`)) {
        return true;
      }
      if (candidate.path === leafKey || candidate.path.startsWith(`${leafKey}`)) {
        return true;
      }
      // states bag flowing as states
      if (cursorPath.startsWith('states') && candidate.path.startsWith('states')) {
        return true;
      }
      if (cursorPath.startsWith('events') && candidate.path.startsWith('events')) {
        return true;
      }
      return false;
    });

    if (!upstream) {
      break;
    }
    cursorFrom = upstream.from;
    cursorPath = upstream.path;
  }

  hops.push({
    kind: 'component',
    id: selectedId,
    label: tree.nameById.get(selectedId) ?? selectedId,
    fileName: tree.byId.get(selectedId)?.fileName,
  });

  // Dedupe consecutive identical component hops
  const deduped: FlowHop[] = [];
  for (const hop of hops) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.kind === hop.kind && prev.id === hop.id) {
      continue;
    }
    deduped.push(hop);
  }

  const summary = deduped
    .map((hop) => {
      if (hop.kind === 'source') {
        return `[${hop.sourceKind}] ${hop.label}`;
      }
      if (hop.kind === 'context') {
        return `(ctx) ${hop.label}`;
      }
      return hop.label;
    })
    .join(' → ');

  return {
    incomingPath: edge.path,
    incomingKind: edge.kind,
    hops: deduped,
    summary,
  };
};

export const traceInboundFlow = (
  selectedId: string,
  snapshot: GraphSnapshot,
  tree: TreeLike,
): InboundFlow | null => {
  const selected = tree.byId.get(selectedId);
  if (!selected) {
    return null;
  }

  const propLineages = incomingPropEdges(snapshot, selectedId).map((edge) =>
    buildPropLineage(edge, selectedId, snapshot, tree),
  );

  const ancestors = getAncestors(selectedId, tree.parent);
  const sources: InboundFlow['sources'] = [];
  const contexts: InboundFlow['contexts'] = [];
  const seenSource = new Set<string>();
  const seenContext = new Set<string>();

  ancestors.forEach((readerId, distance) => {
    for (const edge of snapshot.edges) {
      if (edge.type !== 'reads' || edge.from !== readerId) {
        continue;
      }
      const target = snapshot.nodes.find((node) => node.id === edge.to);
      if (!target) {
        continue;
      }
      if (target.type === 'source' && !seenSource.has(target.id)) {
        seenSource.add(target.id);
        sources.push({
          source: target,
          readerId,
          readerName: tree.nameById.get(readerId) ?? readerId,
          distance,
        });
      }
      if (target.type === 'context' && !seenContext.has(target.id)) {
        seenContext.add(target.id);
        contexts.push({
          context: target,
          readerId,
          readerName: tree.nameById.get(readerId) ?? readerId,
          distance,
        });
      }
    }
  });

  sources.sort((a, b) => a.distance - b.distance);
  contexts.sort((a, b) => a.distance - b.distance);

  const propSources = resolvePropSources(selectedId, snapshot, tree);

  return {
    selected,
    propSources,
    propLineages,
    sources,
    contexts,
    hookTypes: selected.hookTypes ?? [],
  };
};

export const traceOutboundFlow = (
  sourceId: string,
  snapshot: GraphSnapshot,
  tree: TreeLike,
): OutboundFlow | null => {
  const source = snapshot.nodes.find(
    (node): node is SourceNode => node.type === 'source' && node.id === sourceId,
  );
  if (!source) {
    return null;
  }

  const consumers: OutboundFlow['consumers'] = [];
  for (const edge of snapshot.edges) {
    if (edge.type !== 'reads' || edge.to !== sourceId) {
      continue;
    }
    const reader = tree.byId.get(edge.from);
    if (!reader) {
      continue;
    }
    const downstream: OutboundFlow['consumers'][number]['downstream'] = [];
    const queue = [...(tree.children.get(reader.id) ?? [])];
    const seen = new Set<string>();
    while (queue.length > 0 && downstream.length < 40) {
      const childId = queue.shift()!;
      if (seen.has(childId)) {
        continue;
      }
      seen.add(childId);
      const prop = outgoingPropEdges(snapshot, reader.id).find((item) => item.to === childId);
      // also props from intermediate nodes
      const via = snapshot.edges.find(
        (item): item is PropEdge =>
          item.type === 'prop' && item.to === childId && getAncestors(childId, tree.parent).includes(reader.id),
      );
      downstream.push({
        id: childId,
        name: tree.nameById.get(childId) ?? childId,
        viaPath: prop?.path ?? via?.path,
      });
      queue.push(...(tree.children.get(childId) ?? []));
    }
    consumers.push({
      componentId: reader.id,
      componentName: reader.name,
      downstream,
    });
  }

  return { source, consumers };
};
