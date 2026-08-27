import {
  getRefId,
  summarizeProp,
  type PropKind,
  type PropSummary,
} from '@dataflow-viz/core';

import { clearFiberRegistry, registerFiber } from './fiber-registry';
import type { Fiber } from './types';
import { ContextConsumer, ContextProvider } from './types';
import {
  findFiberRoots,
  getDisplayName,
  shouldIncludeFiber,
} from './find-roots';

export type SnapshotOptions = {
  redactKeys?: string[];
  maxDepth?: number;
  maxNodes?: number;
  includeHosts?: boolean;
};

export type TreeSnapshotResult = {
  components: Array<{
    id: string;
    name: string;
    propsSummary: Record<string, PropSummary>;
    fileName?: string;
    hookTypes?: string[];
    depth: number;
  }>;
  contexts: Array<{ id: string; name: string }>;
  renders: Array<{ from: string; to: string }>;
  props: Array<{ from: string; to: string; path: string; kind: PropKind }>;
  provides: Array<{ from: string; to: string }>;
  reads: Array<{ from: string; to: string }>;
  fiberIdByObject: WeakMap<object, string>;
};

const DEFAULT_REDACT = ['password', 'token', 'authorization', 'cookie', 'secret'];

const fiberIdMap = new WeakMap<object, string>();
let fiberSeq = 0;

export const getFiberId = (fiber: Fiber): string => {
  const existing = fiberIdMap.get(fiber);
  if (existing) {
    return existing;
  }
  // Prefer alternate sharing same id across renders
  if (fiber.alternate) {
    const altId = fiberIdMap.get(fiber.alternate);
    if (altId) {
      fiberIdMap.set(fiber, altId);
      return altId;
    }
  }
  fiberSeq += 1;
  const id = `fiber_${fiberSeq}`;
  fiberIdMap.set(fiber, id);
  if (fiber.alternate) {
    fiberIdMap.set(fiber.alternate, id);
  }
  return id;
};

const buildPropsSummary = (
  props: Record<string, unknown> | null,
  redactKeys: string[],
): Record<string, PropSummary> => {
  if (!props) {
    return {};
  }
  const summary: Record<string, PropSummary> = {};
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children') {
      continue;
    }
    if (redactKeys.some((redact) => key.toLowerCase().includes(redact.toLowerCase()))) {
      summary[key] = { kind: 'value', typeLabel: 'redacted', preview: '[redacted]' };
      continue;
    }
    summary[key] = summarizeProp(value, key);
  }
  return summary;
};

const collectPropEdges = (
  parentId: string,
  parentProps: Record<string, unknown> | null,
  childId: string,
  childProps: Record<string, unknown> | null,
): Array<{ from: string; to: string; path: string; kind: PropKind }> => {
  if (!parentProps || !childProps) {
    return [];
  }
  const edges: Array<{ from: string; to: string; path: string; kind: PropKind }> = [];
  const parentRefs = new Map<string, { path: string; kind: PropKind }>();

  const indexValue = (value: unknown, path: string) => {
    if (value === null || value === undefined) {
      return;
    }
    if (typeof value === 'function' || typeof value === 'object') {
      parentRefs.set(getRefId(value as object), {
        path,
        kind: typeof value === 'function' ? 'callback' : path === 'states' || path === 'events' ? 'bag' : 'value',
      });
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && (path === 'states' || path === 'events')) {
      for (const [nestedKey, nestedValue] of Object.entries(value as Record<string, unknown>)) {
        if (nestedValue && (typeof nestedValue === 'object' || typeof nestedValue === 'function')) {
          parentRefs.set(getRefId(nestedValue as object), {
            path: `${path}.${nestedKey}`,
            kind: typeof nestedValue === 'function' ? 'callback' : 'value',
          });
        }
      }
    }
  };

  for (const [key, value] of Object.entries(parentProps)) {
    if (key === 'children') {
      continue;
    }
    indexValue(value, key);
  }

  for (const [key, value] of Object.entries(childProps)) {
    if (key === 'children' || value === null || value === undefined) {
      continue;
    }
    if (typeof value !== 'function' && typeof value !== 'object') {
      continue;
    }
    const refId = getRefId(value as object);
    const match = parentRefs.get(refId);
    if (match) {
      edges.push({
        from: parentId,
        to: childId,
        path: match.path === key ? key : `${match.path}→${key}`,
        kind: match.kind,
      });
    } else if (parentProps[key] === value) {
      const summary = summarizeProp(value, key);
      edges.push({
        from: parentId,
        to: childId,
        path: key,
        kind: summary.kind,
      });
    } else if (key in parentProps) {
      // Name match — ref may differ after copy/sort/spread
      const summary = summarizeProp(value, key);
      edges.push({
        from: parentId,
        to: childId,
        path: `${key}~`,
        kind: summary.kind,
      });
    }
  }

  return edges;
};

export const captureFiberTree = (
  options: SnapshotOptions = {},
): TreeSnapshotResult => {
  const redactKeys = options.redactKeys ?? DEFAULT_REDACT;
  const maxDepth = options.maxDepth ?? 40;
  const maxNodes = options.maxNodes ?? 800;

  const components: TreeSnapshotResult['components'] = [];
  const contexts: TreeSnapshotResult['contexts'] = [];
  const renders: TreeSnapshotResult['renders'] = [];
  const props: TreeSnapshotResult['props'] = [];
  const provides: TreeSnapshotResult['provides'] = [];
  const reads: TreeSnapshotResult['reads'] = [];
  const contextIds = new Map<object, string>();

  clearFiberRegistry();

  const roots = findFiberRoots();
  let nodeCount = 0;
  const walked = new Set<Fiber>();

  const walk = (fiber: Fiber | null, parentComponentId: string | null, depth: number) => {
    if (!fiber || depth > maxDepth || nodeCount >= maxNodes || walked.has(fiber)) {
      return;
    }
    walked.add(fiber);

    let nextParent = parentComponentId;
    const include = shouldIncludeFiber(fiber) || (options.includeHosts && fiber.tag === 5);

    if (include && fiber.tag !== 3) {
      const id = getFiberId(fiber);
      registerFiber(id, fiber);
      const name = getDisplayName(fiber);
      const propsSummary = buildPropsSummary(fiber.memoizedProps, redactKeys);
      components.push({
        id,
        name,
        propsSummary,
        fileName: fiber._debugSource?.fileName,
        hookTypes: fiber._debugHookTypes ?? undefined,
        depth,
      });
      nodeCount += 1;

      if (parentComponentId) {
        renders.push({ from: parentComponentId, to: id });
      }

      if (fiber.tag === ContextProvider && fiber.type && typeof fiber.type === 'object') {
        const providerType = fiber.type as { _context?: object; context?: object };
        const contextObj = providerType._context || providerType.context;
        if (contextObj) {
          let contextId = contextIds.get(contextObj);
          if (!contextId) {
            const ctxName =
              (contextObj as { displayName?: string }).displayName || 'Context';
            contextId = `ctx_${contexts.length + 1}_${ctxName}`;
            contextIds.set(contextObj, contextId);
            contexts.push({ id: contextId, name: ctxName });
          }
          provides.push({ from: id, to: contextId });
        }
      }

      if (fiber.tag === ContextConsumer && fiber.type && typeof fiber.type === 'object') {
        const consumerType = fiber.type as { _context?: object; context?: object };
        const contextObj = consumerType._context || consumerType.context;
        if (contextObj) {
          let contextId = contextIds.get(contextObj);
          if (!contextId) {
            const ctxName =
              (contextObj as { displayName?: string }).displayName || 'Context';
            contextId = `ctx_${contexts.length + 1}_${ctxName}`;
            contextIds.set(contextObj, contextId);
            contexts.push({ id: contextId, name: ctxName });
          }
          reads.push({ from: id, to: contextId });
        }
      }

      if (fiber.dependencies?.firstContext) {
        let cursor: { context: { displayName?: string }; next: unknown } | null =
          fiber.dependencies.firstContext;
        let guard = 0;
        while (cursor && guard < 32) {
          guard += 1;
          const contextObj = cursor.context as object;
          let contextId = contextIds.get(contextObj);
          if (!contextId) {
            const ctxName = cursor.context.displayName || 'Context';
            contextId = `ctx_${contexts.length + 1}_${ctxName}`;
            contextIds.set(contextObj, contextId);
            contexts.push({ id: contextId, name: ctxName });
          }
          reads.push({ from: id, to: contextId });
          cursor = cursor.next as typeof cursor;
        }
      }

      nextParent = id;
    }

    if (include && fiber.tag !== 3 && parentComponentId) {
      let parentFiber: Fiber | null = fiber.return;
      while (parentFiber && !shouldIncludeFiber(parentFiber)) {
        parentFiber = parentFiber.return;
      }
      if (parentFiber) {
        props.push(
          ...collectPropEdges(
            getFiberId(parentFiber),
            parentFiber.memoizedProps,
            getFiberId(fiber),
            fiber.memoizedProps,
          ),
        );
      }
    }

    walk(fiber.child, nextParent, include && fiber.tag !== 3 ? depth + 1 : depth);
    walk(fiber.sibling, parentComponentId, depth);
  };

  for (const root of roots) {
    walk(root.child ?? root, null, 0);
  }

  return {
    components,
    contexts,
    renders,
    props,
    provides,
    reads,
    fiberIdByObject: fiberIdMap,
  };
};
