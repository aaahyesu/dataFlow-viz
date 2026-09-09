import type { ComponentNode, GraphSnapshot } from '@dataflow-viz/core';

import { getFiberById, listRegisteredFibers } from '../fiber/fiber-registry';
import type { Fiber } from '../fiber/types';
import { isAppDataContextName, isAmbiguousRelayPropName, isFrameworkContextName } from '../flow/trace';
import {
  collectRtkHookResults,
  endpointMatchesPropName,
  findEntryByEndpointName,
  formatRtkLabel,
  hookTypeToEndpointName,
  matchDtoFieldsToRtkQueries,
  matchValueToHookResults,
  matchValueToRtkQueries,
  type RtkQueryEntry,
} from './rtk';
import { collectApiCacheEntries, formatApiCacheLabel, filterApiCacheDomHit } from './api-cache';
import { rankApiCacheEntry } from './api-quality';
import { collectBagRelayHits, findValueReferencePath } from './state-relay';
import { buildValueTrace, type ValueTraceHop } from './value-trace';
import { getValueAtPath, previewValue } from './value-preview';
import { walkValueForTextScored } from './text-match';

export type DomMatchInput = {
  propName: string;
  nestedPath?: string;
  ownerFiberId?: string;
  ownerName?: string;
  matchKind?: 'prop' | 'context' | 'rtk';
  contextName?: string;
  endpointName?: string;
  relatedFields?: Array<{
    path: string;
    score: number;
    role?: string;
    value?: string | number;
  }>;
};

export type DataSourceKind = 'rtk' | 'context' | 'state' | 'parent' | 'local-hook' | 'unknown';

export type PropDataSource = {
  kind: DataSourceKind;
  label: string;
  detail?: string;
  viaComponentId?: string;
  viaComponentName?: string;
  confidence?: 'exact' | 'nested' | 'overlap' | 'heuristic' | 'name';
  sourceId?: string;
  /** API response 내 필드 경로 (result.scheduleItemList 등) */
  dataPath?: string;
  valuePreview?: string;
};

export type ResolvedPropSource = {
  propName: string;
  typeLabel?: string;
  preview?: string;
  sources: PropDataSource[];
  /** e.g. scheduleItemList ← Travel ← GetScheduleListQuery */
  chain: string;
  /** API → props → 화면 값 추적 */
  valueTrace: ValueTraceHop[];
};

type TreeLike = {
  byId: Map<string, ComponentNode>;
  parent: Map<string, string>;
  nameById: Map<string, string>;
};

const rtkSourceId = (entry: RtkQueryEntry): string =>
  `rtk_${entry.reducerPath}_${entry.cacheKey}`;

const getAncestorIds = (id: string, parent: Map<string, string>, max = 10): string[] => {
  const list: string[] = [];
  let current: string | undefined = id;
  const guard = new Set<string>();
  while (current && !guard.has(current) && list.length < max) {
    guard.add(current);
    list.push(current);
    current = parent.get(current);
  }
  return list;
};

const getFiberForComponent = (componentId: string, fallback?: Fiber | null): Fiber | null =>
  getFiberById(componentId) ?? fallback ?? null;

const readContextValues = (
  fiber: Fiber,
): Array<{ name: string; contextId: string; keys: string[]; value: unknown }> => {
  const hits: Array<{ name: string; contextId: string; keys: string[]; value: unknown }> = [];
  if (!fiber.dependencies?.firstContext) {
    return hits;
  }
  let cursor: { context: { displayName?: string; _currentValue?: unknown }; next: unknown } | null =
    fiber.dependencies.firstContext;
  let guard = 0;
  while (cursor && guard < 32) {
    guard += 1;
    const name = cursor.context.displayName || 'Context';
    const value = cursor.context._currentValue;
    let keys: string[] = [];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      try {
        keys = Object.keys(value as object).slice(0, 30);
      } catch {
        keys = [];
      }
    }
    hits.push({ name, contextId: name, keys, value });
    cursor = cursor.next as typeof cursor;
  }
  return hits;
};

const resolveFromFiberHooks = (
  fiber: Fiber,
  propName: string,
  value: unknown,
  componentId: string,
  componentName: string,
  rtkQueries: RtkQueryEntry[],
): PropDataSource[] => {
  const hits: PropDataSource[] = [];
  const hookResults = collectRtkHookResults(fiber);
  const hookMatch = matchValueToHookResults(value, propName, hookResults);
  if (hookMatch) {
    const cacheHit = findEntryByEndpointName(rtkQueries, hookMatch.entry.endpointName);
    const resolved =
      cacheHit ?? (hookMatch.entry.data != null ? hookMatch.entry : undefined);
    if (resolved?.data != null) {
      hits.push({
        kind: cacheHit ? 'rtk' : 'local-hook',
        label: cacheHit ? formatApiCacheLabel(cacheHit) : formatRtkLabel(hookMatch.entry),
        detail: hookMatch.pathInData
          ? `data.${hookMatch.pathInData}`
          : cacheHit
            ? `cache · ${cacheHit.reducerPath}`
            : undefined,
        viaComponentId: componentId,
        viaComponentName: componentName,
        confidence: hookMatch.confidence,
        sourceId: cacheHit ? rtkSourceId(cacheHit) : rtkSourceId(hookMatch.entry),
        dataPath: hookMatch.pathInData,
        valuePreview: previewValue(
          hookMatch.pathInData
            ? getValueAtPath(resolved.data, hookMatch.pathInData)
            : resolved.data,
        ),
      });
      return hits;
    }
    // Heuristic hook with no payload (e.g. Download mutation name⊃coupon) — keep searching
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const dtoHit = matchDtoFieldsToRtkQueries(value as Record<string, unknown>, rtkQueries);
    if (dtoHit) {
      hits.push({
        kind: 'rtk',
        label: formatApiCacheLabel(dtoHit.entry),
        detail: dtoHit.pathInData
          ? `cache · data.${dtoHit.pathInData}`
          : `cache · ${dtoHit.entry.reducerPath}`,
        viaComponentId: componentId,
        viaComponentName: componentName,
        confidence: dtoHit.confidence,
        sourceId: rtkSourceId(dtoHit.entry),
        dataPath: dtoHit.pathInData,
        valuePreview: previewValue(
          dtoHit.pathInData
            ? getValueAtPath(dtoHit.entry.data, dtoHit.pathInData)
            : dtoHit.entry.data,
        ),
      });
      return hits;
    }
  }

  const hookTypes = fiber._debugHookTypes ?? [];
  for (const hookType of hookTypes) {
    const endpointGuess = hookTypeToEndpointName(hookType);
    if (!endpointGuess) {
      continue;
    }
    if (!endpointMatchesPropName(endpointGuess, propName)) {
      continue;
    }
    const cacheHit = findEntryByEndpointName(rtkQueries, endpointGuess);
    if (!cacheHit?.data) {
      continue;
    }
    hits.push({
      kind: 'rtk',
      label: formatApiCacheLabel(cacheHit),
      detail: hookType,
      viaComponentId: componentId,
      viaComponentName: componentName,
      confidence: 'name',
      sourceId: rtkSourceId(cacheHit),
      valuePreview: previewValue(cacheHit.data),
    });
  }

  const cacheMatch = matchValueToRtkQueries(value, propName, rtkQueries);
  if (cacheMatch) {
    hits.push({
      kind: 'rtk',
      label: formatApiCacheLabel(cacheMatch.entry),
      detail: cacheMatch.pathInData
        ? `cache · data.${cacheMatch.pathInData}`
        : `cache · ${cacheMatch.entry.reducerPath}`,
      viaComponentId: componentId,
      viaComponentName: componentName,
      confidence: cacheMatch.confidence,
      sourceId: rtkSourceId(cacheMatch.entry),
      dataPath: cacheMatch.pathInData,
      valuePreview: previewValue(
        cacheMatch.pathInData
          ? getValueAtPath(cacheMatch.entry.data, cacheMatch.pathInData)
          : cacheMatch.entry.data,
      ),
    });
  }

  return hits;
};

const findContextProviderFiber = (
  contextName: string,
  snapshot: GraphSnapshot,
  tree: TreeLike,
): { id: string; name: string; fiber: Fiber | null } | null => {
  const contextNode = snapshot.nodes.find(
    (node) => node.type === 'context' && node.name === contextName,
  );
  if (!contextNode) {
    return null;
  }
  const provideEdge = snapshot.edges.find(
    (edge) => edge.type === 'provides' && edge.to === contextNode.id,
  );
  if (!provideEdge) {
    return null;
  }
  const provider = tree.byId.get(provideEdge.from);
  return {
    id: provideEdge.from,
    name: provider?.name ?? tree.nameById.get(provideEdge.from) ?? provideEdge.from,
    fiber: getFiberById(provideEdge.from),
  };
};

const resolveContextSources = (
  selectedId: string,
  selectedFiber: Fiber,
  selectedName: string,
  propName: string,
  value: unknown,
  snapshot: GraphSnapshot,
  tree: TreeLike,
  rtkQueries: RtkQueryEntry[],
): PropDataSource[] => {
  const hits: PropDataSource[] = [];
  const contexts = readContextValues(selectedFiber);

  for (const ctx of contexts) {
    if (isFrameworkContextName(ctx.name)) {
      continue;
    }
    const keyMatches =
      ctx.keys.includes(propName) ||
      (propName === 'data' && ctx.keys.includes('data')) ||
      (propName.startsWith('package') && ctx.keys.some((key) => key.includes('package')));
    const valueRefPath =
      value != null && typeof value === 'object'
        ? findValueReferencePath(ctx.value, value, '', 0, 7)
        : null;

    if (!keyMatches && !isAppDataContextName(ctx.name) && !valueRefPath) {
      continue;
    }

    const provider = findContextProviderFiber(ctx.name, snapshot, tree);
    const detail = valueRefPath
      ? `context.${valueRefPath}`
      : keyMatches
        ? `context.${propName}`
        : 'context read';
    hits.push({
      kind: 'context',
      label: ctx.name,
      detail,
      viaComponentId: selectedId,
      viaComponentName: selectedName,
      confidence: valueRefPath ? 'nested' : keyMatches ? 'exact' : 'heuristic',
      dataPath: valueRefPath ?? undefined,
      valuePreview: valueRefPath ? previewValue(getValueAtPath(ctx.value, valueRefPath)) : undefined,
    });

    if (provider?.fiber) {
      const providerHits = resolveFromFiberHooks(
        provider.fiber,
        propName,
        value,
        provider.id,
        provider.name,
        rtkQueries,
      );
      for (const hit of providerHits) {
        hits.push({
          ...hit,
          kind: 'rtk',
          detail: hit.detail ? `${ctx.name} provider · ${hit.detail}` : `${ctx.name} provider`,
        });
      }
    }
  }

  for (const edge of snapshot.edges) {
    if (edge.type !== 'reads' || edge.from !== selectedId) {
      continue;
    }
    const contextNode = snapshot.nodes.find((node) => node.id === edge.to);
    if (!contextNode || contextNode.type !== 'context') {
      continue;
    }
    if (isFrameworkContextName(contextNode.name)) {
      continue;
    }
    if (hits.some((hit) => hit.label === contextNode.name)) {
      continue;
    }
    hits.push({
      kind: 'context',
      label: contextNode.name,
      viaComponentId: selectedId,
      viaComponentName: selectedName,
      confidence: 'name',
    });
  }

  return hits;
};

const CONFIDENCE_RANK: Record<NonNullable<PropDataSource['confidence']>, number> = {
  exact: 5,
  nested: 4,
  overlap: 3,
  name: 2,
  heuristic: 1,
};

const sourceRank = (source: PropDataSource): number => {
  let rank = CONFIDENCE_RANK[source.confidence ?? 'heuristic'] ?? 0;
  if (source.detail && source.detail !== 'prop hint') {
    rank += 0.5;
  }
  if (source.kind === 'local-hook') {
    rank += 0.25;
  }
  return rank;
};

/** UI/display용 — API·Context·parent 중복 제거 */
const compactSourcesForDisplay = (sources: PropDataSource[]): PropDataSource[] => {
  const parents: PropDataSource[] = [];
  const contexts: PropDataSource[] = [];
  const rtkByKey = new Map<string, PropDataSource>();
  const others: PropDataSource[] = [];

  for (const source of sources) {
    if (source.kind === 'parent') {
      const key = source.viaComponentId ?? source.label;
      if (!parents.some((item) => (item.viaComponentId ?? item.label) === key)) {
        parents.push(source);
      }
      continue;
    }
    if (source.kind === 'context') {
      if (!contexts.some((item) => item.label === source.label)) {
        contexts.push(source);
      }
      continue;
    }
    if (source.kind === 'state') {
      const key = `${source.viaComponentId ?? source.label}:${source.detail ?? source.dataPath ?? ''}`;
      if (!others.some((item) => item.kind === 'state' && `${item.viaComponentId}:${item.detail}` === key)) {
        others.push(source);
      }
      continue;
    }
    if (source.kind === 'rtk' || source.kind === 'local-hook') {
      const key = source.sourceId ?? source.label;
      const prev = rtkByKey.get(key);
      if (!prev || sourceRank(source) > sourceRank(prev)) {
        rtkByKey.set(key, source);
      }
      continue;
    }
    others.push(source);
  }

  return [...parents, ...contexts, ...Array.from(rtkByKey.values()), ...others];
};

const dedupeSources = compactSourcesForDisplay;

const buildChain = (
  propName: string,
  sources: PropDataSource[],
  relayNames: string[] = [],
): string => {
  const rtk = sources.find((source) => source.kind === 'rtk' || source.kind === 'local-hook');
  const context = sources.find((source) => source.kind === 'context');
  const parents = sources.filter((source) => source.kind === 'parent');

  const parts: string[] = [propName];
  const relay =
    parents.length > 0
      ? parents.map((source) => source.viaComponentName ?? source.label)
      : relayNames;
  if (relay.length > 0) {
    parts.push(relay.join(' → '));
  }
  if (rtk?.viaComponentName && !relay.includes(rtk.viaComponentName)) {
    parts.push(`← ${rtk.viaComponentName}`);
  }
  if (context) {
    parts.push(`(${context.label})`);
  }
  if (rtk) {
    parts.push(`← ${rtk.label}`);
  } else if (sources.length === 0) {
    parts.push('← ?');
  }
  return parts.join(' ');
};

const resolvePropForComponent = (
  propName: string,
  value: unknown,
  componentId: string,
  componentName: string,
  fiber: Fiber | null,
  snapshot: GraphSnapshot,
  tree: TreeLike,
  rtkQueries: RtkQueryEntry[],
): PropDataSource[] => {
  if (!fiber) {
    return [];
  }
  return [
    ...resolveFromFiberHooks(fiber, propName, value, componentId, componentName, rtkQueries),
    ...resolveContextSources(
      componentId,
      fiber,
      componentName,
      propName,
      value,
      snapshot,
      tree,
      rtkQueries,
    ),
  ];
};

export const resolvePropSources = (
  selectedId: string,
  snapshot: GraphSnapshot,
  tree: TreeLike,
  traceContext?: { domText?: string; nestedPropPath?: string },
): ResolvedPropSource[] => {
  const selected = tree.byId.get(selectedId);
  const selectedFiber = getFiberForComponent(selectedId);
  if (!selected) {
    return [];
  }

  const ancestorIds = getAncestorIds(selectedId, tree.parent);
  const ancestorFibers = ancestorIds
    .slice(1)
    .map((id) => ({ id, fiber: getFiberForComponent(id), name: tree.nameById.get(id) ?? id }));

  const rtkQueries = collectApiCacheEntries(listRegisteredFibers(), selectedFiber);

  const propKeys = selectedFiber?.memoizedProps
    ? Object.keys(selectedFiber.memoizedProps).filter((key) => key !== 'children')
    : Object.keys(selected.propsSummary);

  const resolved: ResolvedPropSource[] = [];

  for (const propName of propKeys) {
    const summary = selected.propsSummary[propName];
    const value = selectedFiber?.memoizedProps?.[propName];
    const sources: PropDataSource[] = [];
    const relayNames: string[] = [];

    for (const ancestor of ancestorFibers) {
      const ancestorNode = tree.byId.get(ancestor.id);
      const hasPropEdge = snapshot.edges.some(
        (edge) =>
          edge.type === 'prop' &&
          edge.from === ancestor.id &&
          edge.to === selectedId &&
          (edge.path === propName ||
            edge.path.startsWith(`${propName}~`) ||
            edge.path.endsWith(`→${propName}`) ||
            edge.path.startsWith(`${propName}→`)),
      );
      const ancestorHasKey =
        (ancestor.fiber?.memoizedProps && propName in ancestor.fiber.memoizedProps) ||
        (ancestorNode && propName in ancestorNode.propsSummary);
      const directPass =
        hasPropEdge ||
        (ancestorHasKey &&
          !isFrameworkContextName(ancestor.name) &&
          !(isAmbiguousRelayPropName(propName) && !hasPropEdge));

      if (directPass) {
        relayNames.push(ancestor.name);
        sources.push({
          kind: 'parent',
          label: ancestor.name,
          detail: `props.${propName}`,
          viaComponentId: ancestor.id,
          viaComponentName: ancestor.name,
          confidence: 'exact',
        });
      }

      if (!ancestor.fiber) {
        continue;
      }

      const ancestorValue = ancestor.fiber.memoizedProps?.[propName] ?? value;
      sources.push(
        ...resolveFromFiberHooks(
          ancestor.fiber,
          propName,
          ancestorValue,
          ancestor.id,
          ancestor.name,
          rtkQueries,
        ),
      );
    }

    if (selectedFiber) {
      sources.push(
        ...resolvePropForComponent(
          propName,
          value,
          selectedId,
          selected.name,
          selectedFiber,
          snapshot,
          tree,
          rtkQueries,
        ),
      );
      const bagHits = collectBagRelayHits(value, ancestorFibers, selectedFiber);
      for (const hit of bagHits) {
        sources.push({
          kind: hit.kind === 'state' ? 'state' : 'context',
          label: hit.kind === 'state' ? `${hit.viaComponentName} · hook state` : hit.label,
          detail: hit.path,
          viaComponentId: hit.viaComponentId,
          viaComponentName: hit.viaComponentName,
          confidence: hit.confidence,
          dataPath: hit.path,
          valuePreview: previewValue(value),
        });
      }
    } else if (rtkQueries.length > 0) {
      const cacheMatch = matchValueToRtkQueries(value, propName, rtkQueries);
      if (cacheMatch) {
        sources.push({
          kind: 'rtk',
          label: formatApiCacheLabel(cacheMatch.entry),
          detail: cacheMatch.pathInData ? `cache · data.${cacheMatch.pathInData}` : 'cache',
          viaComponentId: selectedId,
          viaComponentName: selected.name,
          confidence: cacheMatch.confidence,
          sourceId: rtkSourceId(cacheMatch.entry),
          dataPath: cacheMatch.pathInData,
          valuePreview: previewValue(
            cacheMatch.pathInData
              ? getValueAtPath(cacheMatch.entry.data, cacheMatch.pathInData)
              : cacheMatch.entry.data,
          ),
        });
      }
    }

    const deduped = dedupeSources(sources);
    const valueTrace = buildValueTrace({
      selectedId,
      selectedName: selected.name,
      propName,
      propValue: value,
      nestedPropPath: traceContext?.nestedPropPath,
      domText: traceContext?.domText ?? '',
      sources: deduped,
      relayNames,
      snapshot,
      tree,
      rtkQueries,
    });
    resolved.push({
      propName,
      typeLabel: summary?.typeLabel,
      preview: summary?.preview,
      sources: deduped,
      chain: buildChain(propName, deduped, relayNames),
      valueTrace,
    });
  }

  resolved.sort((a, b) => {
    const aScore = a.sources.some((source) => source.kind === 'rtk' || source.kind === 'local-hook') ? 2 : a.sources.length > 0 ? 1 : 0;
    const bScore = b.sources.some((source) => source.kind === 'rtk' || source.kind === 'local-hook') ? 2 : b.sources.length > 0 ? 1 : 0;
    if (aScore !== bScore) {
      return bScore - aScore;
    }
    return a.propName.localeCompare(b.propName);
  });

  return resolved;
};

/**
 * Resolve a DOM text match that may live on props, context, or RTK cache.
 * (joined arrays / formatted dates often aren't literal prop strings)
 */
export const resolveDomMatch = (
  match: DomMatchInput,
  selectedId: string,
  snapshot: GraphSnapshot,
  tree: TreeLike,
  domText: string,
  propsOverride?: Record<string, unknown> | null,
  seedFiber?: Fiber | null,
): ResolvedPropSource | null => {
  const ownerId = match.ownerFiberId ?? selectedId;
  const ownerName = match.ownerName ?? tree.nameById.get(ownerId) ?? ownerId;
  const ownerFiber = getFiberForComponent(ownerId) ?? seedFiber ?? null;

  const rtkQueries = collectApiCacheEntries(listRegisteredFibers(), ownerFiber);

  const propsBag =
    ownerFiber?.memoizedProps ??
    propsOverride ??
    null;

  const resolvePropValue = (propName: string): unknown => {
    if (propsBag && propName in propsBag) {
      return propsBag[propName];
    }
    return undefined;
  };

  const dtoBagForMatch = (propValue: unknown): unknown => {
    if (propValue && typeof propValue === 'object' && !Array.isArray(propValue)) {
      const record = propValue as Record<string, unknown>;
      // Prefer nested card/entity bags: { coupon: { title, … } }
      for (const key of ['coupon', 'item', 'card', 'data', 'product', 'value']) {
        const nested = record[key];
        if (
          nested &&
          typeof nested === 'object' &&
          !Array.isArray(nested) &&
          ('title' in (nested as object) ||
            'couponCode' in (nested as object) ||
            'couponName' in (nested as object) ||
            'discountPrice' in (nested as object))
        ) {
          return nested;
        }
      }
      if (
        'title' in record ||
        'couponCode' in record ||
        'discountPrice' in record ||
        'couponName' in record
      ) {
        return record;
      }
      return propValue;
    }
    // Leaf string prop — use full props bag / nested entity
    if (propsBag) {
      for (const key of ['coupon', 'item', 'card', 'data', 'product']) {
        const nested = propsBag[key];
        if (
          nested &&
          typeof nested === 'object' &&
          !Array.isArray(nested) &&
          ('title' in (nested as object) ||
            'couponCode' in (nested as object) ||
            'discountPrice' in (nested as object))
        ) {
          return nested;
        }
      }
      if (
        'title' in propsBag ||
        'couponCode' in propsBag ||
        'discountPrice' in propsBag ||
        'couponName' in propsBag
      ) {
        return propsBag;
      }
    }
    return propValue;
  };

  const ensureApiSources = (
    sources: PropDataSource[],
    propValue: unknown,
  ): PropDataSource[] => {
    if (sources.some((source) => source.kind === 'rtk' || source.kind === 'local-hook')) {
      return sources;
    }
    const next = [...sources];
    const dtoCandidate = dtoBagForMatch(propValue);
    if (dtoCandidate && typeof dtoCandidate === 'object' && !Array.isArray(dtoCandidate)) {
      const dtoHit = matchDtoFieldsToRtkQueries(
        dtoCandidate as Record<string, unknown>,
        rtkQueries,
      );
      if (dtoHit) {
        next.push({
          kind: 'rtk',
          label: formatApiCacheLabel(dtoHit.entry),
          detail: dtoHit.pathInData
            ? `cache · data.${dtoHit.pathInData}`
            : `cache · ${dtoHit.entry.reducerPath}`,
          viaComponentId: ownerId,
          viaComponentName: ownerName,
          confidence: dtoHit.confidence,
          sourceId: rtkSourceId(dtoHit.entry),
          dataPath: dtoHit.pathInData,
          valuePreview: previewValue(
            dtoHit.pathInData
              ? getValueAtPath(dtoHit.entry.data, dtoHit.pathInData)
              : dtoHit.entry.data,
          ),
        });
        return next;
      }
    }
    if (domText.trim().length >= 2) {
      let bestEntry: (typeof rtkQueries)[number] | null = null;
      let bestPath: string | undefined;
      let bestScore = 0;
      for (const entry of rtkQueries) {
        if (entry.data == null) {
          continue;
        }
        const textPath = walkValueForTextScored(entry.data, domText, '', 0, 8);
        if (!textPath) {
          continue;
        }
        const minScore =
          textPath.quality === 'coverage' || textPath.quality === 'multi-field'
            ? 150
            : textPath.quality === 'token-overlap'
              ? 280
              : 180;
        if (textPath.score < minScore) {
          continue;
        }
        if (
          !filterApiCacheDomHit(
            entry,
            domText,
            textPath.score,
            textPath.quality,
            textPath.relatedPaths,
          )
        ) {
          continue;
        }
        const ranked = rankApiCacheEntry(
          entry,
          textPath.score,
          textPath.quality,
          textPath.relatedPaths,
          domText,
        );
        if (ranked > bestScore) {
          bestScore = ranked;
          bestEntry = entry;
          bestPath = textPath.path;
        }
      }
      if (bestEntry) {
        next.push({
          kind: 'rtk',
          label: formatApiCacheLabel(bestEntry),
          detail: bestPath
            ? `cache · data.${bestPath}`
            : `cache · ${bestEntry.reducerPath}`,
          viaComponentId: ownerId,
          viaComponentName: ownerName,
          confidence: 'nested',
          sourceId: rtkSourceId(bestEntry),
          dataPath: bestPath,
          valuePreview: previewValue(
            bestPath ? getValueAtPath(bestEntry.data, bestPath) : bestEntry.data,
          ),
        });
      }
    }
    return next;
  };

  // API cache match (RTK ∪ TanStack — no prop/context owner required)
  if (match.matchKind === 'rtk') {
    const endpoint = match.endpointName ?? match.contextName ?? '';
    const entry =
      (endpoint ? findEntryByEndpointName(rtkQueries, endpoint) : undefined) ??
      rtkQueries.find((item) => {
        const hit = walkValueForTextScored(item.data, domText, '', 0, 8);
        return !!hit && hit.score >= 200;
      });

    const dataPath =
      match.nestedPath ||
      (entry ? walkValueForTextScored(entry.data, domText, '', 0, 8)?.path : undefined);

    const sources: PropDataSource[] = [];
    if (entry) {
      sources.push({
        kind: 'rtk',
        label: formatApiCacheLabel(entry),
        detail: dataPath ? `cache · data.${dataPath}` : `cache · ${entry.reducerPath}`,
        viaComponentId: ownerId,
        viaComponentName: ownerName,
        confidence: 'nested',
        sourceId: rtkSourceId(entry),
        dataPath,
        valuePreview: previewValue(
          dataPath ? getValueAtPath(entry.data, dataPath) : entry.data,
        ),
      });
    }

    const valueTrace = buildValueTrace({
      selectedId: ownerId,
      selectedName: ownerName,
      propName: match.propName,
      propValue: dataPath && entry ? getValueAtPath(entry.data, dataPath) : entry?.data,
      nestedPropPath: dataPath,
      domText,
      sources,
      relayNames: [],
      snapshot,
      tree,
      rtkQueries,
      relatedFields: match.relatedFields,
    });

    return {
      propName: match.propName,
      preview: previewValue(
        dataPath && entry ? getValueAtPath(entry.data, dataPath) : entry?.data,
      ),
      sources,
      chain: buildChain(match.propName, sources, []),
      valueTrace,
    };
  }

  // Prefer normal prop resolve when the prop actually exists on the owner.
  // Keep multi-field relatedPaths for compose UI — still resolve props so API
  // cache / hook linkage is not skipped (mapped DTOs need text→API deepen).
  if (match.matchKind !== 'context') {
    const all = resolvePropSources(ownerId, snapshot, tree, {
      domText,
      nestedPropPath: match.nestedPath,
    });
    const hit = all.find((item) => item.propName === match.propName);
    if (hit) {
      const value = resolvePropValue(match.propName);
      const sources = ensureApiSources(hit.sources, value);
      const valueTrace = buildValueTrace({
        selectedId: ownerId,
        selectedName: ownerName,
        propName: match.propName,
        propValue: value ?? propsBag,
        nestedPropPath: match.nestedPath,
        domText,
        sources,
        relayNames: [],
        snapshot,
        tree,
        rtkQueries,
        relatedFields: match.relatedFields,
      });
      return {
        ...hit,
        sources,
        chain: buildChain(match.propName, sources, []),
        valueTrace,
      };
    }

    // Fiber registry empty / truncated — still resolve from captured props + caches
    if (propsBag && match.propName in propsBag) {
      const value = resolvePropValue(match.propName);
      const sources = ensureApiSources(
        [
          {
            kind: 'parent',
            label: ownerName,
            detail: `props.${match.propName}`,
            viaComponentId: ownerId,
            viaComponentName: ownerName,
            confidence: 'exact',
            valuePreview: previewValue(value),
          },
        ],
        value,
      );
      const valueTrace = buildValueTrace({
        selectedId: ownerId,
        selectedName: ownerName,
        propName: match.propName,
        propValue: value ?? propsBag,
        nestedPropPath: match.nestedPath,
        domText,
        sources,
        relayNames: [],
        snapshot,
        tree,
        rtkQueries,
        relatedFields: match.relatedFields,
      });
      return {
        propName: match.propName,
        preview: previewValue(value),
        sources,
        chain: buildChain(match.propName, sources, []),
        valueTrace,
      };
    }
  }

  // Locate context bag value
  let contextValue: unknown;
  let contextLabel = match.contextName ?? 'Context';
  if (ownerFiber?.dependencies?.firstContext) {
    let cursor = ownerFiber.dependencies.firstContext;
    let guard = 0;
    while (cursor && guard < 32) {
      guard += 1;
      const name = cursor.context.displayName || 'Context';
      if (
        match.contextName
          ? name === match.contextName
          : !isFrameworkContextName(name) && isAppDataContextName(name)
      ) {
        contextValue = cursor.context._currentValue;
        contextLabel = name;
        if (match.contextName || contextValue != null) {
          break;
        }
      }
      cursor = cursor.next as typeof cursor;
    }
  }

  // Provider.value fallback
  if (contextValue === undefined && ownerFiber?.memoizedProps?.value != null) {
    contextValue = ownerFiber.memoizedProps.value;
  }

  const bagRoot =
    match.propName && contextValue && typeof contextValue === 'object'
      ? (contextValue as Record<string, unknown>)[match.propName]
      : contextValue;

  const nestedKey =
    match.nestedPath && match.nestedPath.startsWith(`${match.propName}.`)
      ? match.nestedPath.slice(match.propName.length + 1)
      : match.nestedPath && match.nestedPath !== match.propName
        ? match.nestedPath
        : undefined;

  const leafValue =
    nestedKey && bagRoot != null ? getValueAtPath(bagRoot, nestedKey) : bagRoot;

  const leafName =
    match.nestedPath?.split('.').pop()?.replace(/\[\d+\]/g, '') ?? match.propName;

  const sources: PropDataSource[] = [
    {
      kind: 'context',
      label: contextLabel,
      detail: match.nestedPath
        ? `context.${match.nestedPath}`
        : `context.${match.propName}`,
      viaComponentId: ownerId,
      viaComponentName: ownerName,
      confidence: 'exact',
      valuePreview: previewValue(leafValue ?? bagRoot ?? contextValue),
    },
  ];

  let cacheMatch = matchValueToRtkQueries(
    leafValue ?? bagRoot ?? contextValue,
    leafName,
    rtkQueries,
  );

  // Prefer strong text matches only (avoid huge dictionary false positives)
  if (!cacheMatch && domText.trim().length >= 2) {
    let bestText: {
      entry: (typeof rtkQueries)[number];
      pathInData: string;
      confidence: 'nested';
      score: number;
    } | null = null;
    for (const entry of rtkQueries) {
      const textPath = walkValueForTextScored(entry.data, domText, '', 0, 8);
      if (
        !textPath ||
        textPath.score < 300 ||
        (textPath.quality === 'token-overlap' && textPath.score < 900)
      ) {
        continue;
      }
      if (!filterApiCacheDomHit(entry, domText, textPath.score, textPath.quality, textPath.relatedPaths)) {
        continue;
      }
      const ranked = rankApiCacheEntry(
        entry,
        textPath.score,
        textPath.quality,
        textPath.relatedPaths,
        domText,
      );
      if (!bestText || ranked > bestText.score) {
        bestText = {
          entry,
          pathInData: textPath.path,
          confidence: 'nested',
          score: ranked,
        };
      }
    }
    if (bestText) {
      cacheMatch = {
        entry: bestText.entry,
        pathInData: bestText.pathInData,
        confidence: bestText.confidence,
      };
    }
  }

  if (cacheMatch) {
    sources.push({
      kind: 'rtk',
      label: formatApiCacheLabel(cacheMatch.entry),
      detail: cacheMatch.pathInData
        ? `cache · data.${cacheMatch.pathInData}`
        : `cache · ${cacheMatch.entry.reducerPath}`,
      viaComponentId: ownerId,
      viaComponentName: ownerName,
      confidence: cacheMatch.confidence,
      sourceId: rtkSourceId(cacheMatch.entry),
      dataPath: cacheMatch.pathInData,
      valuePreview: previewValue(
        cacheMatch.pathInData
          ? getValueAtPath(cacheMatch.entry.data, cacheMatch.pathInData)
          : cacheMatch.entry.data,
      ),
    });
  }

  if (ownerFiber) {
    sources.push(
      ...resolveFromFiberHooks(
        ownerFiber,
        leafName,
        leafValue ?? bagRoot,
        ownerId,
        ownerName,
        rtkQueries,
      ),
    );
  }

  const provider = findContextProviderFiber(contextLabel, snapshot, tree);
  if (provider?.fiber) {
    sources.push(
      ...resolveFromFiberHooks(
        provider.fiber,
        leafName,
        leafValue ?? bagRoot,
        provider.id,
        provider.name,
        rtkQueries,
      ),
    );
  }

  const deduped = dedupeSources(sources);
  const valueTrace = buildValueTrace({
    selectedId: ownerId,
    selectedName: ownerName,
    propName: match.propName,
    propValue: bagRoot ?? contextValue,
    nestedPropPath: match.nestedPath,
    domText,
    sources: deduped,
    relayNames: [],
    snapshot,
    tree,
    rtkQueries,
    relatedFields: match.relatedFields,
  });

  return {
    propName: match.propName,
    preview: previewValue(leafValue ?? bagRoot),
    sources: deduped,
    chain: buildChain(match.propName, deduped, []),
    valueTrace,
  };
};

export const syncRtkSourcesToStore = (
  graphStore: {
    upsertSource: (node: {
      id: string;
      kind: 'query' | 'store';
      label: string;
      status?: string;
      meta?: Record<string, string | number | boolean | null>;
    }) => void;
    linkComponentToSource: (componentId: string, sourceId: string) => void;
    getSnapshot: () => GraphSnapshot;
  },
  rtkQueries: RtkQueryEntry[],
  componentFibers: Array<{ id: string; fiber: Fiber }>,
): void => {
  const knownIds = new Set<string>();

  for (const entry of rtkQueries) {
    const id = rtkSourceId(entry);
    knownIds.add(id);
    graphStore.upsertSource({
      id,
      kind: 'query',
      label: formatApiCacheLabel(entry),
      status:
        entry.status === 'fulfilled' || entry.status === 'success'
          ? 'success'
          : entry.status,
      meta: {
        reducerPath: entry.reducerPath,
        endpointName: entry.endpointName,
        cacheKey: entry.cacheKey,
      },
    });
  }

  for (const { id, fiber } of componentFibers) {
    const hookResults = collectRtkHookResults(fiber);
    for (const hook of hookResults) {
      const cacheEntry = rtkQueries.find((entry) => entry.endpointName === hook.endpointName);
      if (cacheEntry) {
        graphStore.linkComponentToSource(id, rtkSourceId(cacheEntry));
      }
    }
  }
};
