import type { Fiber } from './types';
import { HostRoot } from './types';
import { matchesLayoutComponentOption } from '../provenance/matching-config';

const REACT_CONTAINER_KEYS = [
  '__reactContainer$',
  '__reactContainer',
  '_reactRootContainer',
] as const;

const findReactRootContainer = (node: Element): unknown => {
  const record = node as Element & Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key.startsWith('__reactContainer') || key.startsWith('__reactFiber')) {
      return record[key];
    }
  }
  for (const key of REACT_CONTAINER_KEYS) {
    if (key in record) {
      return record[key];
    }
  }
  return null;
};

const fiberFromContainer = (container: unknown): Fiber | null => {
  if (!container || typeof container !== 'object') {
    return null;
  }
  const candidate = container as {
    current?: Fiber;
    _internalRoot?: { current?: Fiber };
    stateNode?: { current?: Fiber };
  };
  if (candidate.current && candidate.current.tag === HostRoot) {
    return candidate.current;
  }
  if (candidate._internalRoot?.current) {
    return candidate._internalRoot.current;
  }
  if (candidate.stateNode?.current) {
    return candidate.stateNode.current;
  }
  // Direct fiber on DOM node
  if ('tag' in (container as object) && 'child' in (container as object)) {
    return container as Fiber;
  }
  return null;
};

export const findFiberRoots = (doc: Document = document): Fiber[] => {
  const roots: Fiber[] = [];
  const seen = new Set<Fiber>();

  const tryNode = (node: Element) => {
    const container = findReactRootContainer(node);
    const fiber = fiberFromContainer(container);
    if (fiber && !seen.has(fiber)) {
      seen.add(fiber);
      roots.push(fiber);
    }
    // React 17+: fiber on host node
    const asRecord = node as Element & Record<string, unknown>;
    for (const key of Object.keys(asRecord)) {
      if (!key.startsWith('__reactFiber') && !key.startsWith('__reactInternalInstance')) {
        continue;
      }
      let current = asRecord[key] as Fiber | null;
      while (current?.return) {
        current = current.return;
      }
      if (current && !seen.has(current)) {
        seen.add(current);
        roots.push(current);
      }
    }
  };

  tryNode(doc.documentElement);
  tryNode(doc.body);
  const all = doc.querySelectorAll('[data-reactroot], #__next, #root, #app, [data-dataflow-root]');
  for (const node of all) {
    tryNode(node);
  }

  return roots;
};

export const getDisplayName = (fiber: Fiber): string => {
  const { type, elementType, tag } = fiber;
  if (tag === HostRoot) {
    return 'HostRoot';
  }
  const seen = new Set<unknown>();
  const resolve = (value: unknown): string | null => {
    if (!value || seen.has(value)) {
      return null;
    }
    seen.add(value);
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'function') {
      const fn = value as { displayName?: string; name?: string };
      return fn.displayName || fn.name || 'Anonymous';
    }
    if (typeof value === 'object') {
      const obj = value as {
        displayName?: string;
        name?: string;
        render?: { displayName?: string; name?: string };
        type?: unknown;
      };
      if (obj.displayName) {
        return obj.displayName;
      }
      if (obj.render) {
        return (
          obj.displayName ||
          `ForwardRef(${obj.render.displayName || obj.render.name || 'Anonymous'})`
        );
      }
      if (obj.type) {
        return resolve(obj.type);
      }
    }
    return null;
  };

  return resolve(elementType) || resolve(type) || `Fiber(${fiber.tag})`;
};

export const isHostLike = (fiber: Fiber): boolean => {
  const { tag } = fiber;
  return tag === 5 || tag === 6 || tag === 7 || tag === 8 || tag === 3;
};

export const shouldIncludeFiber = (fiber: Fiber): boolean => {
  if (isHostLike(fiber) && fiber.tag !== 3) {
    return false;
  }
  const name = getDisplayName(fiber);
  if (name.startsWith('Fiber(')) {
    return false;
  }
  // Layout / global-nav shells are never useful pick owners or graph foci
  if (/^(GlobalNav|SiteHeader|NavBar)\w*|^withRedux\(|^MyApp$/i.test(name) || matchesLayoutComponentOption(name)) {
    return false;
  }
  // Skip our own overlay internals
  if (
    name.startsWith('DataflowViz') ||
    name.startsWith('DataflowOverlay') ||
    name.startsWith('ValueInspect') ||
    name.startsWith('ElementPicker') ||
    name.startsWith('BackendShare') ||
    name.startsWith('TraceHop') ||
    name.includes('dataflow-viz') ||
    name.toLowerCase().includes('dataflow')
  ) {
    return false;
  }
  return true;
};
