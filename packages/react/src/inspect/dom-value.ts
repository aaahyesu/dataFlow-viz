import { getFiberById, listRegisteredFibers } from '../fiber/fiber-registry';
import { getDisplayName, shouldIncludeFiber } from '../fiber/find-roots';
import { isAppDataContextName, isFrameworkContextName } from '../flow/trace';
import type { Fiber } from '../fiber/types';
import { ContextProvider } from '../fiber/types';
import { getFiberId } from '../fiber/snapshot';
import { collectApiCacheEntries, filterApiCacheDomHit } from '../provenance/api-cache';
import { rankApiCacheEntry } from '../provenance/api-quality';
import {
  isOpaqueRuntimeKey,
  isOpaqueRuntimeValue,
  isRichCompositeText,
  isSiteConfigFieldPath,
  isStrongMatchQuality,
  isWeakSiteConfigDomMatch,
  hasInsufficientMultiFieldCoverage,
  matchMultiFieldInRecord,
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

const propsBagForMatch = (
  props: Record<string, unknown>,
): Record<string, unknown> => {
  const bag: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children' || typeof value === 'function') {
      continue;
    }
    // Never treat DOM / Fiber / picker payloads as app data
    if (isOpaqueRuntimeKey(key) || isOpaqueRuntimeValue(value)) {
      continue;
    }
    // Overlay inspect props that wrap the clicked Element
    if (key === 'pick' || key === 'domTarget' || key === 'element') {
      continue;
    }
    bag[key] = value;
  }
  return bag;
};

/**
 * Prefer a cross-prop multi-field hit when it covers more sibling leaves
 * than a single nested object (e.g. booking-only vs departure+guide+booking).
 */
const preferRicherMatch = (
  current: DomPropMatch | null,
  candidate: DomPropMatch,
): DomPropMatch => {
  if (!current) {
    return candidate;
  }
  const currentRelated = current.relatedFields?.length ?? 0;
  const candidateRelated = candidate.relatedFields?.length ?? 0;
  if (candidateRelated > currentRelated + 1) {
    return candidate;
  }
  if (candidateRelated >= currentRelated && candidate.score >= current.score) {
    return candidate;
  }
  if (candidate.score > current.score + 80 && candidateRelated >= currentRelated) {
    return candidate;
  }
  if (candidate.score > current.score && candidateRelated === currentRelated) {
    return candidate;
  }
  return current;
};

const matchInProps = (
  props: Record<string, unknown>,
  needle: string,
  maxDepth = 6,
): DomPropMatch | null => {
  let best: DomPropMatch | null = null;
  const bag = propsBagForMatch(props);

  // Cross-prop compose: "|'-joined row from several props (departure + guide + booking)
  const across = matchMultiFieldInRecord(bag, needle, '');
  if (across?.relatedPaths && across.relatedPaths.length >= 2) {
    const rootKey = across.path.split('.')[0]?.split('[')[0] ?? across.path;
    best = {
      propName: rootKey || across.path,
      nestedPath: across.path !== rootKey ? across.path : undefined,
      score: across.score,
      matchKind: 'prop',
      relatedFields: across.relatedPaths,
    };
  }

  for (const [key, value] of Object.entries(bag)) {
    if (isSiteConfigFieldPath(key) && (isRichCompositeText(needle) || needle.length >= 40)) {
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const score = scoreLiteralMatch(String(value), needle);
      if (score > 0) {
        best = preferRicherMatch(best, { propName: key, score, matchKind: 'prop' });
      }
      continue;
    }
    const nested = walkValueForTextScored(value, needle, key, 0, maxDepth);
    if (nested) {
      if (
        isWeakSiteConfigDomMatch(nested.path, needle, nested.score, nested.relatedPaths) ||
        hasInsufficientMultiFieldCoverage(needle, nested.relatedPaths)
      ) {
        continue;
      }
      const rootKey = nested.path.split('.')[0]?.split('[')[0] ?? nested.path;
      best = preferRicherMatch(best, {
        propName: rootKey,
        nestedPath: nested.path !== rootKey ? nested.path : undefined,
        score: nested.score,
        matchKind: 'prop',
        relatedFields: nested.relatedPaths,
      });
    }
  }

  if (!best || best.score < 100) {
    return null;
  }
  if (
    isWeakSiteConfigDomMatch(
      best.nestedPath ?? best.propName,
      needle,
      best.score,
      best.relatedFields,
    ) ||
    hasInsufficientMultiFieldCoverage(needle, best.relatedFields)
  ) {
    return null;
  }
  // Prefer direct leaf props (hashtags="…") over provider value bags (value.hashtags)
  if (best.propName === 'value' && best.nestedPath) {
    const leaf = best.nestedPath.split('.').pop()?.replace(/\[\d+\]/g, '') ?? '';
    if (/^(hashtags|tags|title|label|text|name|description)$/i.test(leaf)) {
      best = { ...best, score: best.score - 180 };
    }
  }
  return best;
};

/** Pick-time only: props on this fiber — no global/RTK/nearby search (keeps click responsive). */
const matchDomTextOnFiberProps = (
  fiberId: string,
  fiberName: string,
  props: Record<string, unknown> | null | undefined,
  needle: string,
): DomPropMatch | null => {
  if (!props) {
    return null;
  }

  // Fast path: exact literal props (hashtags, title, …)
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children' || typeof value === 'function') {
      continue;
    }
    if (
      isOpaqueRuntimeKey(key) ||
      isOpaqueRuntimeValue(value) ||
      key === 'pick' ||
      key === 'domTarget' ||
      key === 'element'
    ) {
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const score = scoreLiteralMatch(String(value), needle);
      if (score >= 1000) {
        return {
          propName: key,
          score: score + 50,
          matchKind: 'prop',
          ownerFiberId: fiberId,
          ownerName: fiberName,
        };
      }
    }
  }

  const hit = matchInProps(props, needle, 4);
  if (!hit) {
    return null;
  }
  return {
    ...hit,
    ownerFiberId: fiberId,
    ownerName: fiberName,
  };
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
    const fullPath = nested.path || bag.name;
    if (
      isWeakSiteConfigDomMatch(fullPath, needle, nested.score, nested.relatedPaths) ||
      (isSiteConfigFieldPath(fullPath) && !isStrongMatchQuality(nested.quality)) ||
      hasInsufficientMultiFieldCoverage(needle, nested.relatedPaths)
    ) {
      continue;
    }
    if (!isAppDataContextName(bag.name) && nested.score < 500) {
      continue;
    }
    if (isRichCompositeText(needle) && nested.score < 400 && !isStrongMatchQuality(nested.quality)) {
      continue;
    }
    const rootKey = nested.path.split('.')[0]?.split('[')[0] ?? nested.path;
    const hit: DomPropMatch = {
      propName: rootKey || bag.name,
      nestedPath: nested.path || undefined,
      score: nested.score,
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
    if (seen.has(fiber) || fiber.tag === 3 || fiber.tag === ContextProvider) {
      return;
    }
    if (shouldIncludeFiber(fiber)) {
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
  const fiberPenalty = name.startsWith('Fiber(') ? -500 : 0;
  const contextPenalty = hit.matchKind === 'context' ? -60 : 0;
  const siteConfigPenalty =
    hit.matchKind === 'context' &&
    isSiteConfigFieldPath(hit.nestedPath ?? hit.propName)
      ? -400
      : 0;
  return {
    ...hit,
    score: hit.score + namePenalty + fiberPenalty + contextPenalty + siteConfigPenalty,
    ownerFiberId: fiberId,
    ownerName: name,
  };
};

const considerFiberProps = (
  fiber: Fiber,
  fiberId: string,
  componentId: string,
  needle: string,
  best: DomPropMatch | null,
): DomPropMatch | null => {
  if (fiberId === componentId || fiber.tag === ContextProvider) {
    return best;
  }
  const name = getDisplayName(fiber);
  if (name.startsWith('Fiber(')) {
    return best;
  }
  const propHit = fiber.memoizedProps ? matchInProps(fiber.memoizedProps, needle) : null;
  if (!propHit) {
    return best;
  }
  const scored = scoreFiberMatch(propHit, fiber, fiberId);
  if (!best || scored.score > best.score) {
    return scored;
  }
  return best;
};

/** Search RTK ∪ TanStack API caches by reconstructed text — priority #1 */
const matchInApiCaches = (
  needle: string,
  ownerId: string,
  ownerFiber?: Fiber | null,
): DomPropMatch | null => {
  const queries = collectApiCacheEntries();
  if (queries.length === 0) {
    return null;
  }
  let best: DomPropMatch | null = null;
  const ownerName = ownerFiber ? getDisplayName(ownerFiber) : ownerId;

  for (const entry of queries) {
    if (entry.data == null) {
      continue;
    }
    const hit = walkValueForTextScored(entry.data, needle, '', 0, 8);
    if (!hit) {
      continue;
    }
    const minScore = isStrongMatchQuality(hit.quality) ? 120 : 200;
    if (hit.score < minScore) {
      continue;
    }
    if (isWeakSiteConfigDomMatch(hit.path, needle, hit.score, hit.relatedPaths)) {
      continue;
    }
    if (hasInsufficientMultiFieldCoverage(needle, hit.relatedPaths)) {
      continue;
    }
    if (isSiteConfigFieldPath(hit.path) && !isStrongMatchQuality(hit.quality)) {
      continue;
    }
    if (!filterApiCacheDomHit(entry, needle, hit.score, hit.quality, hit.relatedPaths)) {
      continue;
    }
    const rootKey = hit.path.split('.')[0]?.split('[')[0] ?? 'data';
    const rankedScore = rankApiCacheEntry(entry, hit.score, hit.quality) + 40;
    const candidate: DomPropMatch = {
      propName: rootKey,
      nestedPath: hit.path || undefined,
      score: rankedScore,
      matchKind: 'rtk',
      endpointName: entry.endpointName,
      contextName: entry.endpointName,
      ownerFiberId: ownerId,
      ownerName,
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
 * Priority: RTK API cache → props on render components → context (strict).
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
  const ownerName = selectedFiber ? getDisplayName(selectedFiber) : undefined;

  const rtkHit = matchInApiCaches(needle, componentId, selectedFiber);

  let weakDirect: DomPropMatch | null = null;

  if (selectedProps) {
    const direct = matchInProps(selectedProps, needle);
    if (direct && direct.score >= 200) {
      return {
        ...direct,
        ownerFiberId: componentId,
        ownerName,
      };
    }
    weakDirect = direct;
  }

  let bestProps: DomPropMatch | null = null;
  for (const fiber of collectNearbyFibers(selectedFiber)) {
    bestProps = considerFiberProps(
      fiber,
      getFiberId(fiber),
      componentId,
      needle,
      bestProps,
    );
  }

  if (rtkHit && rtkHit.score >= 200) {
    const propsBeatsRtk =
      bestProps &&
      bestProps.score >= rtkHit.score + 80 &&
      bestProps.score >= 500;
    if (!propsBeatsRtk) {
      return rtkHit;
    }
  }

  if (bestProps && bestProps.score >= 100) {
    if (
      !/__react|pendingProps|memoizedProps|_debugOwner|\.return\.|\.alternate\./i.test(
        bestProps.nestedPath ?? bestProps.propName,
      )
    ) {
      return bestProps;
    }
  }

  // Broaden: any registered fiber (page pick often misses deep children in BFS)
  let bestGlobal: DomPropMatch | null = bestProps;
  const registered = listRegisteredFibers();
  for (let index = 0; index < Math.min(registered.length, 220); index += 1) {
    const fiber = registered[index]!;
    bestGlobal = considerFiberProps(
      fiber,
      getFiberId(fiber),
      componentId,
      needle,
      bestGlobal,
    );
  }

  if (bestGlobal && bestGlobal.score >= 100) {
    if (
      !/__react|pendingProps|memoizedProps|_debugOwner|\.return\.|\.alternate\./i.test(
        bestGlobal.nestedPath ?? bestGlobal.propName,
      )
    ) {
      return bestGlobal;
    }
  }

  if (rtkHit && rtkHit.score >= 120) {
    return rtkHit;
  }

  if (selectedFiber) {
    const ctxHit = matchInContexts(selectedFiber, needle);
    if (ctxHit && ctxHit.score >= 400) {
      return scoreFiberMatch(ctxHit, selectedFiber, componentId);
    }
    if (ctxHit && (!weakDirect || ctxHit.score > weakDirect.score)) {
      weakDirect = scoreFiberMatch(ctxHit, selectedFiber, componentId);
    }
  }

  if (weakDirect && weakDirect.score >= 100) {
    return {
      ...weakDirect,
      ownerFiberId: weakDirect.ownerFiberId ?? componentId,
      ownerName: weakDirect.ownerName ?? ownerName,
    };
  }

  return null;
};

type PickCandidate = {
  fiberId: string;
  name: string;
  fiber: import('../fiber/types').Fiber;
};

/**
 * Re-rank inspect candidates by DOM text match (host-agnostic).
 *
 * Prefer the nearest render owner (Card/Item/…), not a Provider whose `value`
 * bag merely contains the same string. Provider bags are for provenance after
 * pick — not for choosing which component DevTools would highlight.
 */
export const pickFiberIdForDomText = (
  candidates: PickCandidate[],
  domText: string,
  defaultFiberId: string,
): string => {
  const needle = normalizeText(domText);
  if (!needle || needle.length < 2 || candidates.length === 0) {
    return defaultFiberId;
  }

  let bestId = defaultFiberId;
  let bestScore = 0;
  let bestIndex = Number.POSITIVE_INFINITY;

  const list = candidates.slice(0, 14);
  for (let index = 0; index < list.length; index += 1) {
    const cand = list[index]!;
    const match = matchDomTextOnFiberProps(
      cand.fiberId,
      cand.name,
      cand.fiber.memoizedProps ?? undefined,
      needle,
    );
    if (!match) {
      continue;
    }
    let score = match.score;
    const isProvider = /Provider$/i.test(cand.name);
    const isValueBag = match.propName === 'value' && !!match.nestedPath;

    // Direct leaf prop (hashtags="…") beats Provider.value.tags
    if (!match.nestedPath && match.score >= 1000) {
      score += 320;
    }
    if (isValueBag) {
      score -= 420;
    }
    if (isProvider) {
      score -= 500;
    }
    // Prefer nearer owners when scores are close (DevTools-like)
    score += Math.max(0, 40 - index * 3);

    const better =
      score > bestScore || (score === bestScore && index < bestIndex);
    if (better && score >= 200) {
      bestScore = score;
      bestId = cand.fiberId;
      bestIndex = index;
    }
    // Exact literal on a non-provider leaf — stop early
    if (!isProvider && !match.nestedPath && match.score >= 1000) {
      break;
    }
  }

  // No useful leaf prop match: keep DevTools-like default (never promote Provider shell)
  if (bestScore < 200) {
    return defaultFiberId;
  }
  const bestCand = list.find((item) => item.fiberId === bestId);
  if (bestCand && /Provider$/i.test(bestCand.name)) {
    const nearerOwner = list.find(
      (item) =>
        !/Provider$/i.test(item.name) &&
        list.indexOf(item) < list.indexOf(bestCand),
    );
    if (nearerOwner) {
      return nearerOwner.fiberId;
    }
    if (defaultFiberId !== bestId) {
      return defaultFiberId;
    }
  }
  return bestId;
};
