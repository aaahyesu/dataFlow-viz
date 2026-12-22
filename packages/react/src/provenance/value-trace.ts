import type { GraphSnapshot, PropEdge } from '@dataflow-viz/core';

import { getFiberById } from '../fiber/fiber-registry';
import {
  isAmbiguousRelayPropName,
  isFrameworkContextName,
} from '../flow/trace';
import { findEntryByEndpointName, type RtkQueryEntry } from './rtk';
import { formatApiCacheLabel, filterApiCacheDomHit, resolveApiEndpointDisplay } from './api-cache';
import { rankApiCacheEntry } from './api-quality';
import type { PropDataSource } from './resolve';
import { findPathForTextInValue, getValueAtPath, previewValue } from './value-preview';
import {
  collectSiblingFieldHits,
  dedupeRelatedByValue,
  isStrongMatchQuality,
  isOpaqueRuntimeKey,
  isOpaqueRuntimeValue,
  prioritizeRelatedForCompose,
  pruneRedundantNumericRelated,
  walkValueForTextScored,
  type MatchQuality,
} from './text-match';

export type RelatedApiField = {
  role?: string;
  fieldPath: string;
  valuePreview?: string;
  responseJson?: string;
};

export type PathConfidence = 'exact' | 'estimated';

export type ValueTraceHop = {
  kind: 'api' | 'context' | 'state' | 'transform' | 'prop' | 'render';
  label: string;
  /** response.result.productName */
  fieldPath?: string;
  valuePreview?: string;
  /** sort / mapper / ?? [] 등 — only when there is real evidence */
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
  /**
   * How sure we are about fieldPath (host-agnostic).
   * exact: leaf value + name evidence; estimated: text/token walk — do not treat as proven mapper.
   */
  pathConfidence?: PathConfidence;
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
      if (isOpaqueRuntimeValue(value)) {
        return;
      }
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (isOpaqueRuntimeKey(key) || isOpaqueRuntimeValue(child)) {
          continue;
        }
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

const isRelayNoiseName = (name: string): boolean =>
  isNoiseName(name) || isFrameworkContextName(name);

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
        (typeof expected === 'string' &&
          typeof value === 'string' &&
          normalizeComparableString(value) === normalizeComparableString(expected)) ||
        (typeof expected === 'number' &&
          typeof value === 'string' &&
          value.trim() !== '' &&
          Number(value) === expected) ||
        (typeof expected === 'string' &&
          typeof value === 'number' &&
          /^\d+$/.test(expected.trim()) &&
          Number(expected) === value) ||
        (typeof expected === 'string' &&
          typeof value === 'number' &&
          /^\d{1,3}(,\d{3})+$/.test(expected.trim()) &&
          Number(expected.replace(/,/g, '')) === value);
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
      if (isOpaqueRuntimeValue(value)) {
        return;
      }
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (isOpaqueRuntimeKey(key) || isOpaqueRuntimeValue(child)) {
          continue;
        }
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

const normalizeComparableString = (value: unknown): string => {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value).replace(/\s+/g, ' ').trim();
};

const valuesMatch = (left: unknown, right: unknown): boolean => {
  if (left === right) {
    return true;
  }
  if (typeof left === 'string' && typeof right === 'string') {
    return normalizeComparableString(left) === normalizeComparableString(right);
  }
  return String(left) === String(right);
};

/** Host-agnostic synonyms (tags ↔ hashtags, etc.) */
const leafNameCandidates = (preferredLeaf?: string): string[] => {
  if (!preferredLeaf) {
    return [];
  }
  const lower = preferredLeaf.toLowerCase();
  const synonyms: Record<string, string[]> = {
    tags: ['hashtags', 'tagList', 'hashTags'],
    hashtags: ['tags', 'tagList', 'hashTags'],
  };
  const extra = synonyms[lower] ?? [];
  return [preferredLeaf, ...extra.filter((item) => item !== preferredLeaf)];
};

const resolveApiFieldPath = (
  apiData: unknown,
  leafValue: unknown,
  preferredLeaf?: string,
): { path: string; confidence: PathConfidence } | null => {
  if (apiData == null || leafValue === undefined || leafValue === null) {
    return null;
  }

  const leaves = leafNameCandidates(preferredLeaf);
  for (const leaf of leaves) {
    const path = findPathForExactValue(apiData, leafValue, leaf);
    if (path) {
      return { path, confidence: 'exact' };
    }
  }
  if (!preferredLeaf) {
    const path = findPathForExactValue(apiData, leafValue, undefined);
    if (path) {
      return { path, confidence: 'exact' };
    }
  }

  for (const leaf of leaves) {
    const guessed = guessPathFromLeaf(apiData, leaf);
    if (!guessed) {
      continue;
    }
    const at = getValueAtPath(apiData, guessed);
    if (valuesMatch(at, leafValue)) {
      return { path: guessed, confidence: 'exact' };
    }
    if (typeof at === 'string' && typeof leafValue === 'string' && at.length > 0) {
      return { path: guessed, confidence: 'estimated' };
    }
  }

  return null;
};

const formatApiHopFieldPath = (
  apiFieldPath: string | undefined,
  propLeafName?: string,
): string | undefined => {
  if (apiFieldPath) {
    return `response.${apiFieldPath.replace(/^response\./, '')}`;
  }
  if (propLeafName) {
    return `(unresolved — expected response.*.${propLeafName})`;
  }
  return undefined;
};

/** True when path resolves to an object/array wrapper, not a scalar leaf. */
const isContainerAtPath = (data: unknown, path: string | undefined): boolean => {
  if (!path) {
    return false;
  }
  const at = getValueAtPath(data, path);
  return at !== null && at !== undefined && typeof at === 'object';
};

/**
 * When the primary API path is a single leaf (e.g. result[0].couponName),
 * re-scan the parent object so all DOM-visible siblings are listed
 * (discountAmount, minApplyPrice, validityPeriod, …).
 */
const collectRelatedFromApiParent = (
  data: unknown,
  leafPath: string | undefined,
  domText: string,
): RelatedMatchField[] => {
  const text = domText.trim();
  if (!text || text.length < 2 || data == null) {
    return [];
  }

  const parentPath = leafPath
    ? leafPath.replace(/\.[^.\[\]]+$/, '')
    : '';
  const recordValue = parentPath ? getValueAtPath(data, parentPath) : data;
  if (!recordValue || typeof recordValue !== 'object' || Array.isArray(recordValue)) {
    // Try each array element under a shallow `result` / `data` wrapper
    if (recordValue == null && !leafPath) {
      return [];
    }
    if (Array.isArray(recordValue)) {
      return [];
    }
    return [];
  }

  const prefix = parentPath || '';
  const hits = dedupeRelatedByValue(
    collectSiblingFieldHits(recordValue as Record<string, unknown>, text, prefix),
  );
  return hits.map((hit) => ({
    path: hit.path,
    score: hit.score,
    role: hit.role,
    value: hit.value,
  }));
};

/** Map a UI DTO bag (mapped card props) onto API leaves that appear in DOM text. */
const collectRelatedFromDtoBag = (
  data: unknown,
  dto: Record<string, unknown> | null | undefined,
  domText: string,
): RelatedMatchField[] => {
  if (!dto || data == null || domText.trim().length < 2) {
    return [];
  }
  const out: RelatedMatchField[] = [];
  const push = (role: string, value: unknown) => {
    if (value === null || value === undefined) {
      return;
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      return;
    }
    const leafValue: string | number = typeof value === 'boolean' ? String(value) : value;
    const path = findPathForExactValue(data, leafValue, role);
    if (!path) {
      // discountPrice "30,000" ↔ discountAmount 30000
      if (typeof leafValue === 'string' && /^\d{1,3}(,\d{3})+$/.test(leafValue.trim())) {
        const num = Number(leafValue.replace(/,/g, ''));
        if (Number.isFinite(num)) {
          const byNum = findPathForExactValue(data, num, role);
          if (byNum) {
            out.push({ path: byNum, score: 240, role, value: num });
          }
        }
      }
      return;
    }
    out.push({ path, score: 260, role, value: leafValue });
  };

  push('couponName', dto.title ?? dto.couponName ?? dto.name);
  push('couponCode', dto.couponCode ?? dto.code);
  push('discountAmount', dto.discountPrice ?? dto.discountAmount);
  push('minApplyPrice', dto.minApplyPrice);
  push('validityPeriod', dto.expireDate ?? dto.validityPeriod);
  push('productNo', dto.productNo);

  // expireDate "30" (string) ↔ validityPeriod 30
  if (typeof dto.expireDate === 'string' && /^\d+$/.test(dto.expireDate.trim())) {
    push('validityPeriod', Number(dto.expireDate));
  }

  return out;
};

const asDtoBag = (value: unknown): Record<string, unknown> | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    'title' in record ||
    'couponName' in record ||
    'discountPrice' in record ||
    'couponCode' in record
  ) {
    return record;
  }
  for (const key of ['coupon', 'item', 'card', 'data']) {
    const nested = record[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const bag = nested as Record<string, unknown>;
      if ('title' in bag || 'couponName' in bag || 'discountPrice' in bag) {
        return bag;
      }
    }
  }
  return null;
};

/**
 * When reference matching locked onto a wrapper (e.g. `result`), walk DOM text
 * inside that subtree (or the full payload) to recover leaf / multi-field paths.
 */
const deepenPathWithDomText = (
  data: unknown,
  domText: string,
  wrapperPath: string | undefined,
): {
  path?: string;
  relatedPaths?: RelatedMatchField[];
  score: number;
  quality?: MatchQuality;
} | null => {
  const text = domText.trim();
  if (!text || text.length < 2 || data == null) {
    return null;
  }

  const useWrapper = wrapperPath && isContainerAtPath(data, wrapperPath);
  const root = useWrapper ? getValueAtPath(data, wrapperPath!) : data;
  const pathPrefix = useWrapper ? wrapperPath! : '';
  if (root == null) {
    return null;
  }

  const hit = walkValueForTextScored(root, text, pathPrefix, 0, 8);
  if (!hit || hit.score < 150) {
    return null;
  }
  if (hit.quality === 'token-overlap' && hit.score < 350) {
    return null;
  }

  let path = hit.path;
  // If walk still returned the wrapper itself, prefer the strongest related leaf
  if (
    path &&
    wrapperPath &&
    (path === wrapperPath || isContainerAtPath(data, path)) &&
    hit.relatedPaths &&
    hit.relatedPaths.length > 0
  ) {
    const primary = [...hit.relatedPaths].sort(
      (left, right) =>
        right.score - left.score ||
        String(right.value ?? '').length - String(left.value ?? '').length,
    )[0];
    if (primary) {
      path = primary.path;
    }
  }

  return {
    path,
    relatedPaths: hit.relatedPaths,
    score: hit.score,
    quality: hit.quality,
  };
};

const pickBestRtkByDomText = (
  queries: RtkQueryEntry[],
  domText: string,
): {
  entry: RtkQueryEntry;
  path?: string;
  relatedPaths?: RelatedMatchField[];
  score: number;
  quality?: MatchQuality;
} | null => {
  let best: {
    entry: RtkQueryEntry;
    path?: string;
    relatedPaths?: RelatedMatchField[];
    score: number;
    quality?: MatchQuality;
  } | null = null;
  for (const entry of queries) {
    if (entry.data == null) {
      continue;
    }
    const hit = walkValueForTextScored(entry.data, domText, '', 0, 8);
    if (!hit || hit.score < 120) {
      continue;
    }
    if (hit.quality === 'token-overlap' && hit.score < 280) {
      continue;
    }
    if (!filterApiCacheDomHit(entry, domText, hit.score, hit.quality, hit.relatedPaths)) {
      continue;
    }
    const ranked = rankApiCacheEntry(
      entry,
      hit.score,
      hit.quality,
      hit.relatedPaths,
      domText,
    );
    if (!best || ranked > best.score) {
      best = {
        entry,
        path: hit.path,
        relatedPaths: hit.relatedPaths,
        score: ranked,
        quality: hit.quality,
      };
    }
  }
  return best;
};

const resolveLeafPropValue = (
  propValue: unknown,
  propName: string,
  nestedPropPath?: string,
): unknown => {
  if (!nestedPropPath || propValue == null || typeof propValue !== 'object') {
    return propValue;
  }
  const nestedKey = nestedPropPath.startsWith(`${propName}.`)
    ? nestedPropPath.slice(propName.length + 1)
    : nestedPropPath.includes('.')
      ? nestedPropPath.split('.').slice(1).join('.')
      : nestedPropPath;
  if (!nestedKey) {
    return propValue;
  }
  return getValueAtPath(propValue, nestedKey);
};

/**
 * Context/prop bags are often filled from an API once to avoid refetch.
 * Find that API by exact leaf value + preferred field name (host-agnostic).
 */
const findRtkByExactLeafValue = (
  queries: RtkQueryEntry[],
  value: unknown,
  preferredLeaf?: string,
): { entry: RtkQueryEntry; path: string; confidence: PathConfidence } | null => {
  if (value === null || value === undefined) {
    return null;
  }
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'boolean'
  ) {
    return null;
  }
  if (typeof value === 'string' && value.trim().length < 2) {
    return null;
  }

  let best: {
    entry: RtkQueryEntry;
    path: string;
    confidence: PathConfidence;
    score: number;
  } | null = null;

  for (const entry of queries) {
    if (entry.data == null) {
      continue;
    }
    const resolved = resolveApiFieldPath(entry.data, value, preferredLeaf);
    if (!resolved) {
      continue;
    }
    const leaf = resolved.path.split('.').pop()?.replace(/\[\d+\]/g, '') ?? '';
    let score = resolved.confidence === 'exact' ? 400 : 200;
    if (preferredLeaf) {
      const pref = preferredLeaf.toLowerCase();
      const leafLower = leaf.toLowerCase();
      if (leafLower === pref) {
        score += 300;
      } else if (leafNameCandidates(preferredLeaf).some((item) => item.toLowerCase() === leafLower)) {
        score += 220;
      }
    }
    if (!best || score > best.score) {
      best = {
        entry,
        path: resolved.path,
        confidence: resolved.confidence,
        score,
      };
    }
  }
  return best
    ? { entry: best.entry, path: best.path, confidence: best.confidence }
    : null;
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
  const stateSource = sources.find((source) => source.kind === 'state');
  const contextSource = sources.find((source) => source.kind === 'context');

  let apiEntry: RtkQueryEntry | undefined;
  let apiFieldPath: string | undefined = apiSource ? parseDataPathFromSource(apiSource) : undefined;
  let relatedFromRtk: RelatedMatchField[] | undefined;
  let pathConfidence: PathConfidence = apiFieldPath ? 'exact' : 'estimated';

  const propLeafName =
    nestedPropPath?.split('.').pop()?.replace(/\[\d+\]/g, '') ?? propName;
  const leafPropValue = resolveLeafPropValue(propValue, propName, nestedPropPath);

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

  // Resolve API field path from screen leaf value + name (tags ↔ hashtags synonyms)
  if (apiEntry?.data != null && leafPropValue !== undefined && leafPropValue !== null) {
    const resolved = resolveApiFieldPath(apiEntry.data, leafPropValue, propLeafName);
    if (resolved) {
      apiFieldPath = resolved.path;
      pathConfidence = resolved.confidence;
    }
  }

  if (
    leafPropValue !== undefined &&
    leafPropValue !== null &&
    (!apiFieldPath || pathConfidence !== 'exact')
  ) {
    const byExact = findRtkByExactLeafValue(rtkQueries, leafPropValue, propLeafName);
    if (byExact) {
      const canReplace =
        !apiEntry ||
        !apiFieldPath ||
        pathConfidence !== 'exact' ||
        byExact.confidence === 'exact' ||
        byExact.entry.endpointName === apiEntry.endpointName;
      if (canReplace) {
        apiEntry = byExact.entry;
        apiFieldPath = byExact.path;
        pathConfidence = byExact.confidence;
      }
    }
  }

  // Text walk when leaf path is unknown, OR deepen when path is still a wrapper
  // (props often relay `result` by reference — that must not freeze fieldPath).
  if (domText.trim().length >= 2) {
    const pathIsWrapper =
      !!apiEntry?.data && (!apiFieldPath || isContainerAtPath(apiEntry.data, apiFieldPath));
    const leafIsWrapper = leafPropValue !== null && typeof leafPropValue === 'object';

    if (!apiFieldPath || pathIsWrapper || leafIsWrapper) {
      if (apiEntry?.data != null && (pathIsWrapper || leafIsWrapper)) {
        const deepened = deepenPathWithDomText(apiEntry.data, domText, apiFieldPath);
        if (deepened?.path) {
          const improved =
            !apiFieldPath ||
            isContainerAtPath(apiEntry.data, apiFieldPath) ||
            (deepened.relatedPaths?.length ?? 0) > 1;
          if (improved) {
            apiFieldPath = deepened.path;
            pathConfidence = deepened.quality === 'exact' ? 'exact' : 'estimated';
          }
          if (deepened.relatedPaths?.length) {
            relatedFromRtk = deepened.relatedPaths;
          }
        }
      }

      if (!apiFieldPath || (apiEntry?.data != null && isContainerAtPath(apiEntry.data, apiFieldPath)) || !apiEntry?.data) {
        const byText = pickBestRtkByDomText(rtkQueries, domText);
        if (byText) {
          const strongText = isStrongMatchQuality(byText.quality) || byText.score >= 900;
          const coverageOk =
            byText.quality === 'coverage' ||
            byText.quality === 'multi-field' ||
            (byText.relatedPaths?.length ?? 0) > 1 ||
            byText.score >= 400;
          const currentEmpty = !apiEntry || apiEntry.data == null;
          const betterEndpoint =
            currentEmpty ||
            (coverageOk &&
              !!apiEntry &&
              byText.entry.endpointName !== apiEntry.endpointName &&
              byText.score >= 300);

          if (!apiEntry || betterEndpoint) {
            apiEntry = byText.entry;
          }

          if (
            byText.path &&
            (strongText || coverageOk) &&
            byText.entry.endpointName === apiEntry?.endpointName
          ) {
            const textLeaf = byText.path.split('.').pop()?.replace(/\[\d+\]/g, '') ?? '';
            const leafOk =
              !propLeafName ||
              textLeaf.toLowerCase() === propLeafName.toLowerCase() ||
              leafNameCandidates(propLeafName).some(
                (item) => item.toLowerCase() === textLeaf.toLowerCase(),
              ) ||
              (apiEntry?.data != null &&
                (!apiFieldPath || isContainerAtPath(apiEntry.data, apiFieldPath)) &&
                !isContainerAtPath(byText.entry.data, byText.path)) ||
              coverageOk;
            if (leafOk || (byText.relatedPaths?.length ?? 0) > 1) {
              apiFieldPath = byText.path;
              pathConfidence =
                byText.quality === 'exact' || byText.quality === 'multi-field'
                  ? 'exact'
                  : 'estimated';
            }
          }
          if (byText.relatedPaths?.length) {
            relatedFromRtk = byText.relatedPaths;
          }
        }
      }
    }
  }

  if (!apiFieldPath && apiEntry?.data && propLeafName) {
    const inferred = resolveApiFieldPath(apiEntry.data, leafPropValue, propLeafName);
    if (inferred) {
      apiFieldPath = inferred.path;
      pathConfidence = inferred.confidence;
    }
  }

  const dtoBag = asDtoBag(propValue);
  const fromParent = apiEntry?.data
    ? collectRelatedFromApiParent(apiEntry.data, apiFieldPath, domText)
    : [];
  const fromDto = apiEntry?.data
    ? collectRelatedFromDtoBag(apiEntry.data, dtoBag, domText)
    : [];

  const mergedRelated = prioritizeRelatedForCompose(
    dedupeRelatedMatchFields(
      pruneRedundantNumericRelated(
        [
          ...(relatedFields ?? []),
          ...(relatedFromRtk ?? []),
          ...fromParent,
          ...fromDto,
        ].map((field) => ({
          path: field.path,
          score: field.score ?? 0,
          role: field.role,
          value: field.value,
        })),
        domText,
      ),
    ).map((field) => ({
      path: field.path,
      score: field.score ?? 0,
      role: field.role,
      value: field.value,
    })),
    domText,
    8,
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

      let path: string | null = null;
      // Sibling / DTO scans often already carry a real API path
      if (field.path) {
        const atField = getValueAtPath(apiEntry.data, field.path);
        if (
          atField !== undefined &&
          (field.value === undefined ||
            atField === field.value ||
            String(atField) === String(field.value) ||
            (typeof field.value === 'string' &&
              /^\d{1,3}(,\d{3})+$/.test(field.value.trim()) &&
              Number(field.value.replace(/,/g, '')) === atField) ||
            (typeof field.value === 'string' &&
              /^\d+$/.test(field.value.trim()) &&
              Number(field.value) === atField))
        ) {
          path = field.path;
        }
      }
      if (!path && field.value !== undefined) {
        path = findPathForExactValue(apiEntry.data, field.value, leaf);
      }
      if (!path && leaf) {
        const guessed = guessPathFromLeaf(apiEntry.data, leaf);
        if (guessed && field.value !== undefined) {
          const atGuess = getValueAtPath(apiEntry.data, guessed);
          if (atGuess === field.value || String(atGuess) === String(field.value)) {
            path = guessed;
          }
        } else if (guessed && field.value === undefined) {
          path = guessed;
        }
      }
      // Do not fall back to prop path as if it were an API path
      if (!path) {
        continue;
      }
      path = path.replace(/^response\./, '');
      if (seenPaths.has(path)) {
        continue;
      }
      seenPaths.add(path);
      if (field.value !== undefined) {
        seenValues.add(valueKey);
      }
      const at = getValueAtPath(apiEntry.data, path) ?? field.value;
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
      apiFieldPath && apiEntry
        ? getValueAtPath(apiEntry.data, apiFieldPath)
        : undefined;
    const argsPreview =
      apiEntry?.originalArgs && typeof apiEntry.originalArgs === 'object'
        ? previewValue(apiEntry.originalArgs, 64)
        : undefined;
    const fieldPath =
      relatedApiFields.length > 1
        ? relatedApiFields.map((item) => item.fieldPath).join(' · ')
        : formatApiHopFieldPath(apiFieldPath, propLeafName);

    const screenLeafPreview =
      leafPropValue !== undefined && leafPropValue !== null
        ? previewValue(leafPropValue, 200)
        : domText.trim().length >= 2
          ? previewValue(domText.trim(), 200)
          : previewValue(atPath);

    hops.push({
      kind: 'api',
      label:
        apiSource?.label ??
        (apiEntry ? formatApiCacheLabel(apiEntry) : 'API'),
      fieldPath,
      valuePreview:
        relatedApiFields.length > 1
          ? relatedApiFields.map((item) => `${item.role}=${item.valuePreview}`).join(' · ')
          : screenLeafPreview,
      transform: argsPreview ? `args ${argsPreview}` : undefined,
      endpointName: apiEntry
        ? resolveApiEndpointDisplay(apiEntry)
        : apiSource?.label?.split(' · ')[0]?.trim(),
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
          : atPath !== undefined
            ? prettyJson(atPath, 4000)
            : undefined,
      relatedFields: relatedApiFields.length > 0 ? relatedApiFields : undefined,
      pathConfidence: relatedApiFields.length > 1 ? 'exact' : pathConfidence,
    });
  }

  if (stateSource) {
    hops.push({
      kind: 'state',
      label: stateSource.viaComponentName ?? stateSource.label,
      fieldPath: stateSource.dataPath ?? stateSource.detail,
      valuePreview: stateSource.valuePreview ?? previewValue(propValue),
      componentId: stateSource.viaComponentId,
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

    // Resolve preview from context bag (host-agnostic: propName / nested path / text)
    const fillFromBag = (bag: unknown, bagLabel: string): boolean => {
      if (bag == null) {
        return false;
      }
      if (nestedPropPath?.startsWith(`${bagLabel}.`)) {
        const nestedKey = nestedPropPath.slice(bagLabel.length + 1);
        ctxPath = `context.${bagLabel}.${nestedKey}`;
        ctxPreview = previewValue(getValueAtPath(bag, nestedKey));
        return true;
      }
      if (nestedPropPath && bagLabel === propName) {
        const nestedKey = nestedPropPath.startsWith(`${propName}.`)
          ? nestedPropPath.slice(propName.length + 1)
          : nestedPropPath;
        ctxPath = nestedKey ? `context.${propName}.${nestedKey}` : `context.${propName}`;
        ctxPreview = previewValue(nestedKey ? getValueAtPath(bag, nestedKey) : bag);
        return true;
      }
      if (leafPropValue !== undefined && leafPropValue !== null) {
        ctxPath = nestedPropPath ? `context.${nestedPropPath}` : `context.${bagLabel}`;
        ctxPreview = previewValue(leafPropValue);
        return true;
      }
      if (domText.trim().length >= 2) {
        const path = findPathForTextInValue(bag, domText);
        ctxPath = path ? `context.${bagLabel}.${path}` : `context.${bagLabel}`;
        ctxPreview = previewValue(path ? getValueAtPath(bag, path) : bag);
        return true;
      }
      ctxPath = `context.${bagLabel}`;
      ctxPreview = previewValue(bag);
      return true;
    };

    let cursor = ctxFiber?.dependencies?.firstContext ?? null;
    let guard = 0;
    while (cursor && guard < 16) {
      guard += 1;
      const ctxValue = cursor.context._currentValue;
      if (ctxValue && typeof ctxValue === 'object') {
        const record = ctxValue as Record<string, unknown>;
        if (propName in record && record[propName] != null) {
          fillFromBag(record[propName], propName);
          break;
        }
        // Common cache bag key used by many apps (React Query style, etc.)
        if ('data' in record && record.data != null) {
          fillFromBag(record.data, 'data');
          break;
        }
        if (domText.trim().length >= 2) {
          const path = findPathForTextInValue(ctxValue, domText);
          if (path) {
            ctxPath = `context.${path}`;
            ctxPreview = previewValue(getValueAtPath(ctxValue, path));
            break;
          }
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

  // Transform hop ONLY with evidence (Fiber prop edge rename / format).
  // Do NOT invent `apiLeaf → propLeaf` from mismatched text walks — that lied
  // about mappers (e.g. similarWords → hashtags) in host apps.
  {
    const parentSource = sources.find((source) => source.kind === 'parent');
    if (parentSource?.viaComponentId) {
      const pass = getPropPassInfo(
        parentSource.viaComponentId,
        selectedId,
        propName,
        snapshot,
      );
      if (pass.found && pass.transform?.includes('→')) {
        hops.push({
          kind: 'transform',
          label: parentSource.viaComponentName ?? selectedName,
          fieldPath: nestedPropPath ?? propName,
          transform: pass.transform,
          valuePreview: previewValue(leafPropValue ?? propValue),
        });
      }
    }
  }

  // Format transform: only when screen looks like a formatted version of the raw leaf
  // (not when a single date field was falsely paired with a full itinerary string)
  // and NOT when UI is a multi-field compose ("CityA row|3n5d" ≠ format of night=3)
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
    const isComposeUi =
      mergedRelated.length > 1 ||
      screen.includes('|') ||
      /\d+\s*박\s*\d+\s*일/.test(screen) ||
      (screen.includes('출발') && screen.length > rawStr.length + 4);
    const rawDate = rawStr.replace(/\D/g, '');
    const rawDateKey =
      rawDate.length === 8 ? rawDate : rawDate.length === 14 ? rawDate.slice(0, 8) : '';
    const screenDates =
      screen.match(/\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}/g)?.map((item) => {
        const parts = item.split(/[.\-/]/);
        return `${parts[0]}${parts[1]?.padStart(2, '0')}${parts[2]?.padStart(2, '0')}`;
      }) ?? [];
    // Plain text that appears verbatim on screen is the same value next to sibling
    // text (`○ {title}`), not a date/locale format — only numeric/date-like raw
    // values (3 → "3명", 2024-01-02 → "2024-01-02 (화)") count as formatted by containment.
    const rawIsNumericLike = /^[\d\s.,:+\-/]+$/.test(rawStr);
    const looksFormatted =
      !isComposeUi &&
      !!rawStr &&
      !!screen &&
      rawStr !== screen &&
      ((rawIsNumericLike && screen.includes(rawStr)) ||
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
    if (isRelayNoiseName(parentName) || parentName === selectedName) {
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
    if (isRelayNoiseName(parentName)) {
      cursor = parentId;
      continue;
    }
    if (parents.some((source) => source.viaComponentId === parentId)) {
      cursor = parentId;
      continue;
    }
    const pass = getPropPassInfo(parentId, cursor, propName, snapshot);
    const parentFiber = getFiberById(parentId);
    const ambiguous = isAmbiguousRelayPropName(propName);
    const hasProp =
      pass.found ||
      (!ambiguous &&
        parentFiber?.memoizedProps != null &&
        propName in parentFiber.memoizedProps) ||
      (!ambiguous && relayNames.includes(parentName));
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
    if (isRelayNoiseName(parentName)) {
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

/** Shorten absolute/module paths for display (last 2 segments). */
export const shortFile = (fileName?: string): string => {
  if (!fileName) {
    return '';
  }
  const parts = fileName.replace(/\\/g, '/').split('/');
  return parts.slice(-2).join('/');
};

export type DebugSourceLocation = {
  fileName: string;
  lineNumber: number;
  columnNumber?: number;
};

/** Copy/display path: `packages/.../File.tsx:54:7` (repo-searchable, no bundler prefix). */
export const formatDevtoolsSource = (source: DebugSourceLocation): string => {
  const col =
    source.columnNumber != null && source.columnNumber >= 0 ? `:${source.columnNumber}` : '';
  return `${source.fileName}:${source.lineNumber}${col}`;
};

/** Display label — short path + line (panel); copy uses formatDevtoolsSource. */
export const formatSourceFileLabel = (
  fileName?: string,
  lineNumber?: number,
  columnNumber?: number,
): string | undefined => {
  if (!fileName) {
    return undefined;
  }
  if (lineNumber != null && lineNumber > 0) {
    const col = columnNumber != null && columnNumber >= 0 ? `:${columnNumber}` : '';
    return `${shortFile(fileName)}:${lineNumber}${col}`;
  }
  return shortFile(fileName) || undefined;
};

/**
 * Walk fiber → return for first `_debugSource` (React ≤18).
 * @deprecated Prefer `resolveFiberSourceLocation` (React 19 uses `_debugStack`).
 */
export const resolveDebugSource = (
  fiber: { _debugSource?: DebugSourceLocation | null; return?: unknown } | null,
  maxDepth = 24,
): DebugSourceLocation | null => {
  let current = fiber;
  let guard = 0;
  while (current && guard < maxDepth) {
    guard += 1;
    const source = current._debugSource;
    if (source?.fileName && source.lineNumber != null && source.lineNumber > 0) {
      return {
        fileName: source.fileName,
        lineNumber: source.lineNumber,
        columnNumber: source.columnNumber,
      };
    }
    current = current.return as typeof current;
  }
  return null;
};

/**
 * Compress delivery hops (excluding API) into one chain string.
 * Labels/paths come from runtime hops only — host-agnostic.
 */
export const buildViaChain = (
  hops: ValueTraceHop[],
): { chain: string; transforms: string[] } => {
  const parts: string[] = [];
  const transforms: string[] = [];

  const pushPart = (part: string) => {
    const trimmed = part.trim();
    if (!trimmed || isNoiseName(trimmed)) {
      return;
    }
    if (/\.(deps|next|queue)(\.|$|\[)/.test(trimmed) || /components\.\//.test(trimmed)) {
      return;
    }
    if (parts[parts.length - 1] === trimmed) {
      return;
    }
    parts.push(trimmed);
  };

  for (const hop of hops) {
    if (hop.kind === 'api') {
      continue;
    }
    if (hop.kind === 'transform') {
      const hint = hop.transform ?? hop.label;
      if (hint && !transforms.includes(hint)) {
        transforms.push(hint);
      }
      continue;
    }
    if (hop.kind === 'state') {
      pushPart(hop.fieldPath ? `state · ${hop.fieldPath}` : `state · ${hop.label}`);
      continue;
    }
    if (hop.kind === 'context') {
      pushPart(hop.fieldPath ? `${hop.label} · ${hop.fieldPath}` : hop.label);
      continue;
    }
    if (hop.kind === 'prop') {
      const path = hop.fieldPath ?? hop.label;
      pushPart(path.startsWith('props') ? path : `props.${path}`);
      continue;
    }
    if (hop.kind === 'render') {
      pushPart(hop.label);
    }
  }

  return { chain: parts.join(' → '), transforms };
};

export type ShareMeta = {
  componentName?: string;
  fileLabel?: string;
};

/** Backend share text — host-agnostic; never present estimated paths as proven. */
export const buildBackendShareText = (
  hops: ValueTraceHop[],
  meta?: ShareMeta,
): string | null => {
  const apiHop = hops.find((hop) => hop.kind === 'api');
  if (!apiHop) {
    return null;
  }
  const via = buildViaChain(hops);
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
    if (!rawPath || rawPath.startsWith('(unresolved')) {
      lines.push(
        'Response path: (unresolved — open network tab and search for the screen text in the API response)',
      );
    } else if (apiHop.pathConfidence === 'estimated') {
      lines.push(`Response path (estimated — verify): ${rawPath}`);
    } else {
      lines.push(`Response path: ${rawPath}`);
    }
  }

  if (via.chain) {
    lines.push('');
    lines.push(`Via: ${via.chain}`);
    for (const transform of via.transforms) {
      lines.push(`↳ ${transform}`);
    }
  }

  if (meta?.componentName) {
    lines.push('');
    lines.push(`Component: ${meta.componentName}`);
  }
  if (meta?.fileLabel) {
    lines.push(`File: ${meta.fileLabel}`);
  }

  return lines.join('\n');
};
