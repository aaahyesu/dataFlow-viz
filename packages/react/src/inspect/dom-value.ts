import { getFiberById, listRegisteredFibers } from '../fiber/fiber-registry';
import { getDisplayName, shouldIncludeFiber } from '../fiber/find-roots';
import { isFrameworkContextName } from '../flow/trace';
import type { Fiber } from '../fiber/types';
import { ContextProvider } from '../fiber/types';
import { getFiberId } from '../fiber/snapshot';
import {
  collectRtkQueries,
  findReduxStore,
  findReduxStoreFromFibers,
} from '../provenance/rtk';
import {
  normalizeText,
  walkValueForTextScored,
  scoreLiteralMatch,
} from '../provenance/text-match';

export type DomPickTarget = {
  element: Element;
  tag: string;
  text: string;
  /** trimmed visible text (single line preview) */
  preview: string;
  rect: DOMRect;
};

export type DomPropMatch = {
  propName: string;
  nestedPath?: string;
  score: number;
  /** component that actually owns the matched prop (may differ from pick target) */
  ownerFiberId?: string;
  ownerName?: string;
  /** props vs React context value bag vs RTK cache-only */
  matchKind?: 'prop' | 'context' | 'rtk';
  contextName?: string;
  endpointName?: string;
  /** sibling fields composing one UI string */
  relatedFields?: Array<{
    path: string;
    score: number;
    role?: string;
    value?: string | number;
  }>;
};

export { normalizeText };

export const extractDomPickTarget = (element: Element): DomPickTarget => {
  const text = normalizeText(element.textContent ?? '');
  const preview =
    text.length > 120 ? `${text.slice(0, 120)}…` : text || `<${element.tagName.toLowerCase()}>`;
  return {
    element,
    tag: element.tagName.toLowerCase(),
    text,
    preview,
    rect: element.getBoundingClientRect(),
  };
};

const matchInProps = (
  props: Record<string, unknown>,
  needle: string,
): DomPropMatch | null => {
  let best: DomPropMatch | null = null;

  for (const [key, value] of Object.entries(props)) {
    if (key === 'children') {
      continue;
    }
    if (typeof value === 'function') {
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const score = scoreLiteralMatch(String(value), needle);
      if (score > 0 && (!best || score > best.score)) {
        best = { propName: key, score, matchKind: 'prop' };
      }
      continue;
    }
    const nested = walkValueForTextScored(value, needle, key, 0);
    if (nested) {
      const rootKey = nested.path.split('.')[0]?.split('[')[0] ?? nested.path;
      if (!best || nested.score > best.score) {
        best = {
          propName: rootKey,
          nestedPath: nested.path !== rootKey ? nested.path : undefined,
          score: nested.score,
          matchKind: 'prop',
          relatedFields: nested.relatedPaths,
        };
      }
    }
  }

  if (!best || best.score < 100) {
    return null;
  }
  return best;
};

const contextDisplayName = (fiber: Fiber): string => {
  const type = fiber.type as {
    displayName?: string;
    _context?: { displayName?: string };
  } | null;
  if (type && typeof type === 'object') {
    return type._context?.displayName || type.displayName || 'Context';
  }
  return 'Context';
};

/** Context consumer deps + Provider.value bags on a fiber */
const collectContextBags = (
  fiber: Fiber,
): Array<{ name: string; value: unknown }> => {
  const bags: Array<{ name: string; value: unknown }> = [];
  const seen = new Set<string>();

  if (fiber.tag === ContextProvider) {
    const name = contextDisplayName(fiber);
    if (!isFrameworkContextName(name) && !seen.has(name)) {
      seen.add(name);
      bags.push({ name, value: fiber.memoizedProps?.value });
    }
  }

  let cursor = fiber.dependencies?.firstContext ?? null;
  let guard = 0;
  while (cursor && guard < 32) {
    guard += 1;
    const name = cursor.context.displayName || 'Context';
    if (!isFrameworkContextName(name) && !seen.has(name)) {
      seen.add(name);
      bags.push({ name, value: cursor.context._currentValue });
    }
    cursor = cursor.next as typeof cursor;
  }

  return bags;
};

const matchInContexts = (fiber: Fiber, needle: string): DomPropMatch | null => {
  let best: DomPropMatch | null = null;

  for (const bag of collectContextBags(fiber)) {
    if (bag.value === null || bag.value === undefined) {
      continue;
    }
    const nested = walkValueForTextScored(bag.value, needle, '', 0);
    if (!nested || nested.score < 100) {
      continue;
    }
    const rootKey = nested.path.split('.')[0]?.split('[')[0] ?? nested.path;
    const hit: DomPropMatch = {
      propName: rootKey || bag.name,
      nestedPath: nested.path || undefined,
      score: nested.score + 30,
      matchKind: 'context',
      contextName: bag.name,
      relatedFields: nested.relatedPaths,
    };
    if (!best || hit.score > best.score) {
      best = hit;
    }
  }

  return best;
};

const collectNearbyFibers = (start: Fiber | null): Fiber[] => {
  if (!start) {
    return [];
  }
  const list: Fiber[] = [];
  const seen = new Set<Fiber>();

  const push = (fiber: Fiber) => {
    if (seen.has(fiber) || fiber.tag === 3) {
      return;
    }
    if (fiber.tag === ContextProvider || shouldIncludeFiber(fiber)) {
      seen.add(fiber);
      list.push(fiber);
    }
  };

  let current: Fiber | null = start;
  let guard = 0;
  while (current && guard < 48) {
    guard += 1;
    push(current);
    current = current.return;
  }

  const queue: Array<{ fiber: Fiber; depth: number }> = start.child
    ? [{ fiber: start.child, depth: 0 }]
    : [];
  while (queue.length > 0 && list.length < 160) {
    const item = queue.shift()!;
    if (item.depth > 10) {
      continue;
    }
    push(item.fiber);
    if (item.fiber.child) {
      queue.push({ fiber: item.fiber.child, depth: item.depth + 1 });
    }
    if (item.fiber.sibling) {
      queue.push({ fiber: item.fiber.sibling, depth: item.depth });
    }
  }

  return list;
};

const scoreFiberMatch = (
  hit: DomPropMatch,
  fiber: Fiber,
  fiberId: string,
): DomPropMatch => {
  const name = getDisplayName(fiber);
  const namePenalty = /Page|Layout|Wrapper$/i.test(name) ? -40 : 0;
  const contextBoost = hit.matchKind === 'context' ? 20 : 0;
  return {
    ...hit,
    score: hit.score + namePenalty + contextBoost,
    ownerFiberId: fiberId,
    ownerName: name,
  };
};

const considerFiber = (
  fiber: Fiber,
  fiberId: string,
  componentId: string,
  needle: string,
  best: DomPropMatch | null,
): DomPropMatch | null => {
  if (fiberId === componentId) {
    return best;
  }
  const propHit = fiber.memoizedProps ? matchInProps(fiber.memoizedProps, needle) : null;
  const ctxHit = matchInContexts(fiber, needle);
  const hit =
    propHit && ctxHit
      ? propHit.score >= ctxHit.score
        ? propHit
        : ctxHit
      : (propHit ?? ctxHit);
  if (!hit) {
    return best;
  }
  const scored = scoreFiberMatch(hit, fiber, fiberId);
  if (!best || scored.score > best.score) {
    return scored;
  }
  return best;
};

/** Last resort: search RTK query cache by reconstructed text / joins */
const matchInRtkCache = (needle: string, ownerId: string): DomPropMatch | null => {
  const fibers = listRegisteredFibers();
  const store =
    findReduxStoreFromFibers(fibers) ??
    (fibers[0] ? findReduxStore(fibers[0]) : null);
  if (!store) {
    return null;
  }
  const queries = collectRtkQueries(store.getState());
  let best: DomPropMatch | null = null;

  for (const entry of queries) {
    if (entry.data == null) {
      continue;
    }
    const hit = walkValueForTextScored(entry.data, needle, '', 0, 8);
    if (!hit || hit.score < 200) {
      continue;
    }
    const rootKey = hit.path.split('.')[0]?.split('[')[0] ?? 'data';
    const candidate: DomPropMatch = {
      propName: rootKey,
      nestedPath: hit.path || undefined,
      score: hit.score + 10,
      matchKind: 'rtk',
      endpointName: entry.endpointName,
      contextName: entry.endpointName,
      ownerFiberId: ownerId,
      ownerName: entry.endpointName,
      relatedFields: hit.relatedPaths,
    };
    if (!best || candidate.score > best.score) {
      best = candidate;
    }
  }

  return best;
};

/**
 * Find prop/context/RTK path whose data matches visible DOM text.
 * Searches selected fiber → nearby → all registered fibers → RTK cache.
 */
export const matchPropFromDomText = (
  componentId: string,
  domText: string,
  _propsSummary?: Record<string, { preview?: string }>,
  propsOverride?: Record<string, unknown> | null,
): DomPropMatch | null => {
  const needle = normalizeText(domText);
  if (!needle || needle.length < 2) {
    return null;
  }

  const selectedFiber = getFiberById(componentId);
  const selectedProps =
    propsOverride ?? selectedFiber?.memoizedProps ?? null;

  let weakDirect: DomPropMatch | null = null;

  if (selectedProps) {
    const direct = matchInProps(selectedProps, needle);
    if (direct && direct.score >= 200) {
      return {
        ...direct,
        ownerFiberId: componentId,
        ownerName: selectedFiber ? getDisplayName(selectedFiber) : undefined,
      };
    }
    weakDirect = direct;
  }

  if (selectedFiber) {
    const ctxHit = matchInContexts(selectedFiber, needle);
    if (ctxHit && ctxHit.score >= 200) {
      return scoreFiberMatch(ctxHit, selectedFiber, componentId);
    }
    if (ctxHit && (!weakDirect || ctxHit.score > weakDirect.score)) {
      weakDirect = scoreFiberMatch(ctxHit, selectedFiber, componentId);
    }
  }

  let bestNearby: DomPropMatch | null = null;
  for (const fiber of collectNearbyFibers(selectedFiber)) {
    bestNearby = considerFiber(fiber, getFiberId(fiber), componentId, needle, bestNearby);
  }

  if (bestNearby && bestNearby.score >= 100) {
    return bestNearby;
  }

  // Broaden: any registered fiber (page pick often misses deep children in BFS)
  let bestGlobal: DomPropMatch | null = bestNearby;
  const registered = listRegisteredFibers();
  for (let index = 0; index < Math.min(registered.length, 220); index += 1) {
    const fiber = registered[index]!;
    bestGlobal = considerFiber(fiber, getFiberId(fiber), componentId, needle, bestGlobal);
  }

  if (bestGlobal && bestGlobal.score >= 100) {
    return bestGlobal;
  }

  const rtkHit = matchInRtkCache(needle, componentId);
  if (rtkHit && rtkHit.score >= 200) {
    return rtkHit;
  }

  if (weakDirect && weakDirect.score >= 100) {
    return {
      ...weakDirect,
      ownerFiberId: weakDirect.ownerFiberId ?? componentId,
      ownerName:
        weakDirect.ownerName ??
        (selectedFiber ? getDisplayName(selectedFiber) : undefined),
    };
  }

  if (rtkHit && rtkHit.score >= 100) {
    return rtkHit;
  }

  return null;
};
