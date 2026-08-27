import type { GraphSnapshot, PropEdge } from '@dataflow-viz/core';

import { getFiberById } from '../fiber/fiber-registry';
import { findEntryByEndpointName, type RtkQueryEntry } from './rtk';
import type { PropDataSource } from './resolve';
import { findPathForTextInValue, getValueAtPath, previewValue } from './value-preview';
import { walkValueForTextScored } from './text-match';

export type RelatedApiField = {
  role?: string;
  fieldPath: string;
  valuePreview?: string;
  responseJson?: string;
};

export type ValueTraceHop = {
  kind: 'api' | 'context' | 'transform' | 'prop' | 'render';
  label: string;
  /** response.result.productName */
  fieldPath?: string;
  valuePreview?: string;
  /** sort / mapper / ?? [] 등 */
  transform?: string;
  componentId?: string;
  /** RTK endpoint name (api hop) */
  endpointName?: string;
  /** request payload pretty JSON (api hop) */
  payloadJson?: string;
  /** response leaf pretty JSON at fieldPath (api hop) */
  responseJson?: string;
  /** multiple API leaves composing one UI string */
  relatedFields?: RelatedApiField[];
};

type RelatedMatchField = {
  path: string;
  score?: number;
  role?: string;
  value?: string | number;
};

const dedupeRelatedMatchFields = (hits: RelatedMatchField[]): RelatedMatchField[] => {
  const byValue = new Map<string, RelatedMatchField>();
  for (const hit of hits) {
    const key =
      hit.value !== undefined
        ? `${typeof hit.value}:${String(hit.value)}`
        : `path:${hit.path}`;
    const prev = byValue.get(key);
    if (!prev || (hit.score ?? 0) > (prev.score ?? 0)) {
      byValue.set(key, hit);
    }
  }
  // Also drop duplicate paths
  const seenPath = new Set<string>();
  const out: RelatedMatchField[] = [];
  for (const hit of byValue.values()) {
    if (seenPath.has(hit.path)) {
      continue;
    }
    seenPath.add(hit.path);
    out.push(hit);
  }
  return out;
};

/** Find first path whose leaf key equals preferredLeaf (case-insensitive). */
const guessPathFromLeaf = (root: unknown, preferredLeaf: string, maxDepth = 8): string | null => {
  const pref = preferredLeaf.toLowerCase();
  let found: string | null = null;
  const walk = (value: unknown, path: string, depth: number) => {
    if (found || depth > maxDepth || value === null || value === undefined) {
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < Math.min(value.length, 40); index += 1) {
        walk(value[index], path ? `${path}[${index}]` : `[${index}]`, depth + 1);
      }
      return;
    }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        const next = path ? `${path}.${key}` : key;
        if (key.toLowerCase() === pref) {
          found = next;
          return;
        }
        walk(child, next, depth + 1);
      }
    }
  };
  walk(root, '', 0);
  return found;
};

type TreeLike = {
  parent: Map<string, string>;
  nameById: Map<string, string>;
  byId?: Map<string, { name: string; propsSummary: Record<string, unknown> }>;
};

const NOISE_COMPONENT =
  /^(Root|Anonymous|Provider|Consumer|Context|ForwardRef|Memo|Fragment|Suspense|ErrorBoundary|HydrationBoundary|QueryClientProvider|ConfigProvider|ThemeProvider|AppProvider|AuthProvider|AntdThemeProvider)/i;

const prettyJson = (value: unknown, maxLen = 6000): string => {
  try {
    const text = JSON.stringify(value, null, 2);
    if (typeof text !== 'string') {
      return String(value);
    }
    if (text.length <= maxLen) {
      return text;
    }
    return `${text.slice(0, maxLen)}\n…`;
  } catch {
    return String(value);
  }
};

const parseDataPathFromSource = (source: PropDataSource): string | undefined => {
  if (!source.detail) {
    return undefined;
  }
  if (source.dataPath) {
    return source.dataPath;
  }
  const match = source.detail.match(/(?:data\.|response\.)([\w.[\]]+)/);
  if (match?.[1]) {
    return match[1];
  }
  if (source.detail.includes('cache · data.')) {
    return source.detail.split('cache · data.')[1];
  }
  return undefined;
};

const getPropPassInfo = (
  fromId: string,
  toId: string,
  propName: string,
  snapshot: GraphSnapshot,
): { path: string; transform?: string; found: boolean } => {
  const edge = snapshot.edges.find(
    (item): item is PropEdge =>
      item.type === 'prop' &&
      item.from === fromId &&
      item.to === toId &&
      (item.path === propName ||
        item.path === `${propName}~` ||
        item.path.startsWith(`${propName}→`) ||
        item.path.endsWith(`→${propName}`)),
  );
  if (!edge) {
    return { path: propName, found: false };
  }
  const path = edge.path;
  let transform: string | undefined;
  if (path.endsWith('~')) {
    transform = '값 복사/변환 (참조 끊김 · sort/spread/?? 가능)';
  } else if (path.includes('→')) {
    const [fromKey, toKey] = path.split('→');
    if (fromKey !== toKey) {
      transform = `${fromKey} → ${toKey}`;
    }
  }
  return { path: path.replace(/~$/, '').split('→').pop() ?? propName, transform, found: true };
};

const isNoiseName = (name: string): boolean =>
  NOISE_COMPONENT.test(name) || name === 'Root' || name.startsWith('fiber_');

/** Find path of an exact leaf value; prefer keys matching role/leaf name. */
const findPathForExactValue = (
  root: unknown,
  expected: unknown,
  preferredLeaf?: string,
  maxDepth = 8,
): string | null => {
  const state: { best: { path: string; score: number } | null } = { best: null };

  const walk = (value: unknown, path: string, depth: number) => {
    if (depth > maxDepth || value === null || value === undefined) {
      return;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const same =
        value === expected ||
        (typeof expected === 'number' && Number(value) === expected) ||
        (typeof expected === 'string' && String(value) === expected) ||
        (typeof expected === 'number' &&
          typeof value === 'string' &&
          value.trim() !== '' &&
          Number(value) === expected);
      if (!same) {
        return;
      }
      const leaf = path.split('.').pop()?.replace(/\[\d+\]/g, '') ?? '';
      let score = 40;
      if (preferredLeaf) {
        const pref = preferredLeaf.toLowerCase();
        const leafLower = leaf.toLowerCase();
        if (leafLower === pref) {
          score += 300;
        } else if (leafLower.includes(pref) || pref.includes(leafLower)) {
          score += 160;
        } else {
          // token overlap: availableSeatNumber ↔ restSeat / minSeat
          const prefTokens = pref.split(/(?=[A-Z])|_|-/).map((t) => t.toLowerCase()).filter((t) => t.length >= 3);
          const leafTokens = leafLower.split(/(?=[A-Z])|_|-/).filter((t) => t.length >= 3);
          const overlap = prefTokens.filter((t) => leafTokens.some((l) => l.includes(t) || t.includes(l)));
          if (overlap.length >= 1) {
            score += 120 + overlap.length * 40;
          }
        }
      } else {
        score += 60;
      }
      // Penalize ambiguous calendar/enum keys when matching small numbers
      if (
        typeof expected === 'number' &&
        expected >= 0 &&
        expected <= 31 &&
        /weekday|weekDay|month|className|index$/i.test(leaf)
      ) {
        score -= 200;
      }
      if (!state.best || score > state.best.score) {
        state.best = { path: path || 'value', score };
      }
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < Math.min(value.length, 40); index += 1) {
        walk(value[index], path ? `${path}[${index}]` : `[${index}]`, depth + 1);
      }
      return;
    }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        walk(child, path ? `${path}.${key}` : key, depth + 1);
      }
    }
  };

  walk(root, '', 0);
  // Require a meaningful name match when we know the source leaf — avoid weekday=5 for seat=5
  if (preferredLeaf && state.best && state.best.score < 120) {
    return null;
  }
  return state.best?.path ?? null;
};

const pickBestRtkByDomText = (
  queries: RtkQueryEntry[],
  domText: string,
): {
  entry: RtkQueryEntry;
  path?: string;
  relatedPaths?: RelatedMatchField[];
  score: number;
} | null => {
  let best: {
    entry: RtkQueryEntry;
    path?: string;
    relatedPaths?: RelatedMatchField[];
    score: number;
  } | null = null;
  for (const entry of queries) {
    if (entry.data == null) {
      continue;
    }
    const hit = walkValueForTextScored(entry.data, domText, '', 0, 8);
    if (!hit || hit.score < 150) {
      continue;
    }
    if (!best || hit.score > best.score) {
      best = {
        entry,
        path: hit.path,
        relatedPaths: hit.relatedPaths,
        score: hit.score,
      };
    }
  }
  return best;
};

export const buildValueTrace = (input: {
  selectedId: string;
  selectedName: string;
  propName: string;
  propValue: unknown;
  nestedPropPath?: string;
  domText: string;
  sources: PropDataSource[];
  relayNames: string[];
  snapshot: GraphSnapshot;
  tree: TreeLike;
  rtkQueries: RtkQueryEntry[];
  relatedFields?: RelatedMatchField[];
}): ValueTraceHop[] => {
  const hops: ValueTraceHop[] = [];
  const {
    selectedId,
    selectedName,
    propName,
    propValue,
    nestedPropPath,
    domText,
    sources,
    relayNames,
    snapshot,
    tree,
    rtkQueries,
    relatedFields,
  } = input;

  const apiSource = sources.find(
    (source) => source.kind === 'rtk' || source.kind === 'local-hook',
  );
  const contextSource = sources.find((source) => source.kind === 'context');

  let apiEntry: RtkQueryEntry | undefined;
  let apiFieldPath: string | undefined = apiSource ? parseDataPathFromSource(apiSource) : undefined;
  let relatedFromRtk: RelatedMatchField[] | undefined;

  if (apiSource?.sourceId) {
    apiEntry = rtkQueries.find(
      (entry) => `rtk_${entry.reducerPath}_${entry.cacheKey}` === apiSource.sourceId,
    );
  }
  if (!apiEntry && apiSource?.label) {
    const endpoint = apiSource.label.split(' · ')[0]?.trim();
    if (endpoint) {
      apiEntry = findEntryByEndpointName(rtkQueries, endpoint);
    }
  }

  // Generic fallback: locate API by full screen text (not only by matched prop leaf)
  if (domText.trim().length >= 2) {
    const byText = pickBestRtkByDomText(rtkQueries, domText);
    if (byText) {
      const shouldPreferText = !apiEntry || byText.score >= 200;
      if (shouldPreferText) {
        // Keep existing entry if same endpoint; otherwise upgrade when text match is strong
        if (!apiEntry || byText.score >= (apiFieldPath ? 250 : 150)) {
          apiEntry = byText.entry;
          if (byText.path) {
            apiFieldPath = byText.path;
          }
          relatedFromRtk = byText.relatedPaths;
        }
      } else if (apiEntry && byText.entry.endpointName === apiEntry.endpointName) {
        if (!apiFieldPath && byText.path) {
          apiFieldPath = byText.path;
        }
        relatedFromRtk = byText.relatedPaths ?? relatedFromRtk;
      }
    }
  }

  if (apiEntry?.data && domText.trim().length >= 2) {
    const textPath = findPathForTextInValue(apiEntry.data, domText);
    if (textPath && !apiFieldPath) {
      apiFieldPath = textPath;
    }
  }

  const mergedRelated = dedupeRelatedMatchFields(
    relatedFields?.length ? relatedFields : relatedFromRtk ?? [],
  );

  const relatedApiFields: RelatedApiField[] = [];
  if (mergedRelated.length && apiEntry?.data) {
    const seenPaths = new Set<string>();
    const seenValues = new Set<string>();
    for (const field of mergedRelated) {
      const leaf = field.role ?? field.path.split('.').pop()?.replace(/\[\d+\]/g, '');
      const valueKey = `${typeof field.value}:${String(field.value)}`;
      if (field.value !== undefined && seenValues.has(valueKey)) {
        continue;
      }
      const apiPath =
        field.value !== undefined
          ? findPathForExactValue(apiEntry.data, field.value, leaf)
          : null;
      // Prefer real API path; fall back to leaf-qualified path without wrong collisions
      const path = (apiPath ?? (leaf ? guessPathFromLeaf(apiEntry.data, leaf) : null) ?? field.path).replace(
        /^response\./,
        '',
      );
      if (seenPaths.has(path)) {
        continue;
      }
      seenPaths.add(path);
      if (field.value !== undefined) {
        seenValues.add(valueKey);
      }
      const at = apiPath
        ? getValueAtPath(apiEntry.data, apiPath)
        : getValueAtPath(apiEntry.data, path) ?? field.value;
      relatedApiFields.push({
        role: leaf,
        fieldPath: path,
        valuePreview: previewValue(at),
        responseJson: prettyJson(at, 500),
      });
    }
  }

  if (apiSource || apiEntry) {
    const atPath =
      apiFieldPath !== undefined && apiFieldPath !== '' && apiEntry
        ? getValueAtPath(apiEntry.data, apiFieldPath)
        : apiEntry?.data;
    const argsPreview =
      apiEntry?.originalArgs && typeof apiEntry.originalArgs === 'object'
        ? previewValue(apiEntry.originalArgs, 64)
        : undefined;
    const fieldPath =
      relatedApiFields.length > 1
        ? relatedApiFields.map((item) => item.fieldPath).join(' · ')
        : apiFieldPath !== undefined && apiFieldPath !== ''
          ? `response.${apiFieldPath}`
          : apiEntry
            ? 'response'
            : undefined;

    hops.push({
      kind: 'api',
      label: apiSource?.label ?? (apiEntry ? apiEntry.endpointName : 'API'),
      fieldPath,
      valuePreview:
        relatedApiFields.length > 1
          ? relatedApiFields.map((item) => `${item.role}=${item.valuePreview}`).join(' · ')
          : previewValue(atPath),
      transform: argsPreview ? `args ${argsPreview}` : undefined,
      endpointName: apiEntry?.endpointName ?? apiSource?.label?.split(' · ')[0]?.trim(),
      payloadJson:
        apiEntry?.originalArgs !== undefined
          ? prettyJson(apiEntry.originalArgs, 4000)
          : undefined,
      responseJson:
        relatedApiFields.length > 1
          ? prettyJson(
              Object.fromEntries(
                relatedApiFields.map((item) => [item.role ?? item.fieldPath, item.responseJson]),
              ),
              4000,
            )
          : prettyJson(atPath, 4000),
      relatedFields: relatedApiFields.length > 1 ? relatedApiFields : undefined,
    });
  }

  if (contextSource) {
    const providerId = sources.find((source) => source.kind === 'parent')?.viaComponentId;
    const ctxFiber =
      getFiberById(providerId ?? '') ??
      getFiberById(contextSource.viaComponentId ?? '') ??
      getFiberById(selectedId);
    let ctxPreview: string | undefined;
    let ctxPath = nestedPropPath
      ? `context.${nestedPropPath}`
      : `context.${propName}`;

    // Walk context dependencies looking for packageDetail / data
    let cursor = ctxFiber?.dependencies?.firstContext ?? null;
    let guard = 0;
    while (cursor && guard < 16) {
      guard += 1;
      const ctxValue = cursor.context._currentValue;
      if (ctxValue && typeof ctxValue === 'object') {
        const record = ctxValue as Record<string, unknown>;
        if ('packageDetail' in record && record.packageDetail != null) {
          const detail = record.packageDetail;
          if (nestedPropPath?.startsWith('packageDetail.')) {
            const nestedKey = nestedPropPath.slice('packageDetail.'.length);
            ctxPath = `context.packageDetail.${nestedKey}`;
            ctxPreview = previewValue(getValueAtPath(detail, nestedKey));
          } else if (domText.trim().length >= 2) {
            const path = findPathForTextInValue(detail, domText);
            ctxPath = path ? `context.packageDetail.${path}` : 'context.packageDetail';
            ctxPreview = previewValue(path ? getValueAtPath(detail, path) : detail);
          } else {
            ctxPath = 'context.packageDetail';
            ctxPreview = previewValue(detail);
          }
          break;
        }
        if (propName in record && record[propName] != null) {
          const bag = record[propName];
          if (nestedPropPath?.startsWith(`${propName}.`)) {
            const nestedKey = nestedPropPath.slice(propName.length + 1);
            ctxPath = `context.${propName}.${nestedKey}`;
            ctxPreview = previewValue(getValueAtPath(bag, nestedKey));
          } else if (domText.trim().length >= 2) {
            const path = findPathForTextInValue(bag, domText);
            ctxPath = path ? `context.${propName}.${path}` : `context.${propName}`;
            ctxPreview = previewValue(path ? getValueAtPath(bag, path) : bag);
          } else {
            ctxPath = `context.${propName}`;
            ctxPreview = previewValue(bag);
          }
          break;
        }
        if ('data' in record && record.data != null) {
          const data = record.data;
          if (domText.trim().length >= 2) {
            const path = findPathForTextInValue(data, domText);
            ctxPath = path ? `context.data.${path}` : 'context.data';
            ctxPreview = previewValue(path ? getValueAtPath(data, path) : data);
          } else {
            ctxPath = 'context.data';
            ctxPreview = previewValue(data);
          }
          break;
        }
      }
      cursor = cursor.next as typeof cursor;
    }

    hops.push({
      kind: 'context',
      label: contextSource.label,
      fieldPath: ctxPath,
      valuePreview: ctxPreview ?? contextSource.valuePreview,
      componentId: contextSource.viaComponentId,
    });
  }

  // Detect transform when API field leaf name ≠ prop / nested leaf name
  if (apiFieldPath && nestedPropPath) {
    const apiLeaf = apiFieldPath.split('.').pop()?.replace(/\[\d+\]/g, '') ?? '';
    const propLeaf = nestedPropPath.split('.').pop()?.replace(/\[\d+\]/g, '') ?? propName;
    if (apiLeaf && propLeaf && apiLeaf !== propLeaf) {
      const originName =
        sources.find((source) => source.kind === 'parent')?.viaComponentName ??
        relayNames[0] ??
        selectedName;
      let mappedPreview = previewValue(propValue);
      if (nestedPropPath.startsWith(`${propName}.`) && propValue && typeof propValue === 'object') {
        mappedPreview = previewValue(
          getValueAtPath(propValue, nestedPropPath.slice(propName.length + 1)),
        );
      }
      hops.push({
        kind: 'transform',
        label: originName,
        fieldPath: nestedPropPath,
        transform: `${apiLeaf} → ${propLeaf}`,
        valuePreview: mappedPreview === 'undefined' ? undefined : mappedPreview,
      });
    }
  }

  // Format transform: only when screen looks like a formatted version of the raw leaf
  // (not when a single date field was falsely paired with a full itinerary string)
  {
    let rawLeaf: unknown = propValue;
    if (nestedPropPath && propValue && typeof propValue === 'object') {
      const nestedKey = nestedPropPath.startsWith(`${propName}.`)
        ? nestedPropPath.slice(propName.length + 1)
        : nestedPropPath.includes('.')
          ? nestedPropPath.split('.').slice(1).join('.')
          : nestedPropPath;
      if (nestedKey) {
        rawLeaf = getValueAtPath(propValue, nestedKey);
      }
    }
    const rawStr =
      rawLeaf === null || rawLeaf === undefined
        ? ''
        : String(rawLeaf).replace(/\s+/g, ' ').trim();
    const screen = domText.replace(/\s+/g, ' ').trim();
    const rawDate = rawStr.replace(/\D/g, '');
    const rawDateKey =
      rawDate.length === 8 ? rawDate : rawDate.length === 14 ? rawDate.slice(0, 8) : '';
    const screenDates =
      screen.match(/\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}/g)?.map((item) => {
        const parts = item.split(/[.\-/]/);
        return `${parts[0]}${parts[1]?.padStart(2, '0')}${parts[2]?.padStart(2, '0')}`;
      }) ?? [];
    const looksFormatted =
      !!rawStr &&
      !!screen &&
      rawStr !== screen &&
      (screen.includes(rawStr) ||
        (rawDateKey.length === 8 &&
          screenDates.length <= 2 &&
          screenDates.includes(rawDateKey) &&
          screen.length <= Math.max(48, rawStr.length * 4) &&
          !/출발\s*:|도착\s*:|→/.test(screen)));

    if (looksFormatted && !hops.some((hop) => hop.kind === 'transform')) {
      hops.push({
        kind: 'transform',
        label: selectedName,
        fieldPath: nestedPropPath ?? propName,
        transform: 'format (date/locale)',
        valuePreview: previewValue(screen, 120),
      });
    }
  }

  // Only ancestors that actually own / pass this prop (skip Root etc.)
  const parents = sources.filter(
    (source) =>
      source.kind === 'parent' &&
      source.viaComponentName &&
      !isNoiseName(source.viaComponentName),
  );

  // Walk parent chain nearest-first for display order: API → … → parent → render
  // parents are already nearer-first from resolve; reverse so farther first
  const orderedParents = [...parents].reverse();

  for (const parent of orderedParents) {
    const parentId = parent.viaComponentId;
    if (!parentId) {
      continue;
    }
    const parentName = parent.viaComponentName ?? parent.label;
    if (isNoiseName(parentName) || parentName === selectedName) {
      continue;
    }
    const parentFiber = getFiberById(parentId);
    const parentValue =
      parentFiber?.memoizedProps?.[propName] ??
      (propName in (parentFiber?.memoizedProps ?? {})
        ? parentFiber?.memoizedProps?.[propName]
        : undefined);

    let fieldPath = `props.${propName}`;
    let valuePreview = previewValue(parentValue);
    if (nestedPropPath && parentValue && typeof parentValue === 'object') {
      const nestedKey = nestedPropPath.startsWith(`${propName}.`)
        ? nestedPropPath.slice(propName.length + 1)
        : nestedPropPath.includes('.')
          ? nestedPropPath.split('.').slice(1).join('.')
          : undefined;
      if (nestedKey) {
        const leaf = getValueAtPath(parentValue, nestedKey);
        if (leaf !== undefined) {
          fieldPath = `props.${propName}.${nestedKey}`;
          valuePreview = previewValue(leaf);
        }
      }
    }

    const pass = getPropPassInfo(parentId, selectedId, propName, snapshot);
    hops.push({
      kind: 'prop',
      label: parentName,
      fieldPath,
      valuePreview: valuePreview === 'undefined' ? previewValue(propValue) : valuePreview,
      transform: pass.transform ?? parent.detail,
      componentId: parentId,
    });
  }

  // Also show intermediate relays from tree that pass the prop, excluding noise
  const chainIds: string[] = [];
  let cursor: string | undefined = selectedId;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor) && chainIds.length < 8) {
    guard.add(cursor);
    const parentId = tree.parent.get(cursor);
    if (!parentId) {
      break;
    }
    const parentName = tree.nameById.get(parentId) ?? parentId;
    if (isNoiseName(parentName)) {
      cursor = parentId;
      continue;
    }
    if (parents.some((source) => source.viaComponentId === parentId)) {
      cursor = parentId;
      continue;
    }
    const pass = getPropPassInfo(parentId, cursor, propName, snapshot);
    const parentFiber = getFiberById(parentId);
    const hasProp =
      pass.found ||
      (parentFiber?.memoizedProps != null && propName in parentFiber.memoizedProps) ||
      relayNames.includes(parentName);
    if (hasProp) {
      chainIds.push(parentId);
    }
    cursor = parentId;
  }

  // Insert missing intermediate parents before render (farther first already handled)
  for (const parentId of [...chainIds].reverse()) {
    const parentName = tree.nameById.get(parentId) ?? parentId;
    if (hops.some((hop) => hop.kind === 'prop' && hop.componentId === parentId)) {
      continue;
    }
    if (isNoiseName(parentName)) {
      continue;
    }
    const parentFiber = getFiberById(parentId);
    const parentValue = parentFiber?.memoizedProps?.[propName];
    hops.push({
      kind: 'prop',
      label: parentName,
      fieldPath: `props.${propName}`,
      valuePreview: previewValue(parentValue ?? propValue),
      componentId: parentId,
    });
  }

  let renderPreview: string;
  let renderPath = nestedPropPath
    ? contextSource
      ? `context.${nestedPropPath}`
      : nestedPropPath.startsWith('props.')
        ? nestedPropPath
        : `props.${nestedPropPath}`
    : contextSource
      ? `context.${propName}`
      : `props.${propName}`;
  if (nestedPropPath && propValue && typeof propValue === 'object') {
    const nestedKey = nestedPropPath.startsWith(`${propName}.`)
      ? nestedPropPath.slice(propName.length + 1)
      : nestedPropPath.includes('.')
        ? nestedPropPath.split('.').slice(1).join('.')
        : undefined;
    if (nestedKey) {
      const leaf = getValueAtPath(propValue, nestedKey);
      renderPreview =
        domText.trim().length >= 2
          ? previewValue(domText.trim(), 120)
          : leaf !== undefined
            ? previewValue(leaf, 120)
            : previewValue(propValue);
      renderPath = contextSource
        ? `context.${propName}.${nestedKey}`
        : `props.${propName}.${nestedKey}`;
    } else {
      renderPreview =
        domText.trim().length >= 2 ? previewValue(domText.trim(), 120) : previewValue(propValue);
    }
  } else {
    renderPreview =
      domText.trim().length >= 2 ? previewValue(domText.trim(), 120) : previewValue(propValue);
  }

  hops.push({
    kind: 'render',
    label: selectedName,
    fieldPath: renderPath,
    valuePreview: renderPreview,
    componentId: selectedId,
  });

  return hops;
};

/** 백엔드 공유용 복붙 텍스트 (API / payload / response depth) */
export const buildBackendShareText = (
  hops: ValueTraceHop[],
  _screenText?: string,
): string | null => {
  const apiHop = hops.find((hop) => hop.kind === 'api');
  if (!apiHop) {
    return null;
  }
  const lines = [
    `API: ${apiHop.endpointName ?? apiHop.label}`,
    '',
    'Payload:',
    apiHop.payloadJson ?? '(unknown)',
    '',
  ];

  if (apiHop.relatedFields && apiHop.relatedFields.length > 1) {
    lines.push('Response paths:');
    const seen = new Set<string>();
    for (const field of apiHop.relatedFields) {
      const path = field.fieldPath.replace(/^response\./, '');
      if (seen.has(path)) {
        continue;
      }
      seen.add(path);
      const value =
        field.responseJson ??
        field.valuePreview?.replace(/^"|"$/g, '') ??
        '';
      lines.push(`- ${path} = ${value}`);
    }
  } else {
    const rawPath = apiHop.fieldPath?.replace(/^response\./, '') ?? '';
    lines.push(`Response path: ${rawPath || '(unknown)'}`);
  }

  return lines.join('\n');
};
