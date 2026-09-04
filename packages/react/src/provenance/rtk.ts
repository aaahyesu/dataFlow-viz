import { ContextProvider, type Fiber } from '../fiber/types';
import { isDictionaryLikeApiData } from './api-quality';
import { valuesReferentiallyMatch } from './state-relay';
import { getValueAtPath } from './value-preview';

export type RtkQueryEntry = {
  reducerPath: string;
  cacheKey: string;
  endpointName: string;
  status?: string;
  data: unknown;
  originalArgs?: unknown;
};

export type ReduxLikeStore = {
  getState: () => unknown;
  subscribe: (listener: () => void) => () => void;
  dispatch: (action: unknown) => unknown;
};

type MatchConfidence = 'exact' | 'nested' | 'overlap' | 'heuristic';

export type RtkValueMatch = {
  entry: RtkQueryEntry;
  pathInData?: string;
  confidence: MatchConfidence;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const looksLikeApiSlice = (slice: unknown): slice is { queries: Record<string, unknown> } => {
  if (!isPlainObject(slice) || !isPlainObject(slice.queries)) {
    return false;
  }
  const sample = Object.values(slice.queries).find((item) => item != null);
  return isPlainObject(sample) && typeof sample.endpointName === 'string';
};

export const collectRtkQueries = (rootState: unknown): RtkQueryEntry[] => {
  if (!isPlainObject(rootState)) {
    return [];
  }
  const entries: RtkQueryEntry[] = [];
  for (const [reducerPath, slice] of Object.entries(rootState)) {
    if (!looksLikeApiSlice(slice)) {
      continue;
    }
    for (const [cacheKey, raw] of Object.entries(slice.queries)) {
      if (!isPlainObject(raw) || typeof raw.endpointName !== 'string') {
        continue;
      }
      entries.push({
        reducerPath,
        cacheKey,
        endpointName: raw.endpointName,
        status: typeof raw.status === 'string' ? raw.status : undefined,
        data: raw.data,
        originalArgs: raw.originalArgs,
      });
    }
  }
  return entries;
};

export const hookTypeToEndpointName = (hookType: string): string | null => {
  const match = hookType.match(/^use(?:Lazy|Suspense)?(.+?)(?:Query|Mutation|InfiniteQuery|State)$/);
  if (!match) {
    return null;
  }
  const pascal = match[1]!;
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
};

const findEntryByEndpointName = (
  queries: RtkQueryEntry[],
  endpointName: string,
): RtkQueryEntry | undefined => {
  const normalized = endpointName.toLowerCase();
  return queries.find((entry) => entry.endpointName.toLowerCase() === normalized);
};

export const findReduxStoreFromFibers = (fibers: Fiber[]): ReduxLikeStore | null => {
  for (const fiber of fibers) {
    const hit = findReduxStore(fiber);
    if (hit) {
      return hit;
    }
  }
  return null;
};

export const findReduxStore = (fiber: Fiber | null): ReduxLikeStore | null => {
  const tryStore = (candidate: unknown): ReduxLikeStore | null => {
    if (!candidate || typeof candidate !== 'object') {
      return null;
    }
    const direct = candidate as Partial<ReduxLikeStore>;
    if (
      typeof direct.getState === 'function' &&
      typeof direct.dispatch === 'function' &&
      typeof direct.subscribe === 'function'
    ) {
      return direct as ReduxLikeStore;
    }
    if (isPlainObject(candidate) && 'store' in candidate) {
      return tryStore((candidate as { store?: unknown }).store);
    }
    return null;
  };

  let current = fiber;
  const guard = new Set<Fiber>();
  while (current && !guard.has(current)) {
    guard.add(current);
    if (current.tag === ContextProvider) {
      const hit = tryStore(current.memoizedProps?.value);
      if (hit) {
        return hit;
      }
    }
    current = current.return;
  }
  return null;
};

/** RTK useQuery/useMutation result objects left in fiber hook list */
export const collectRtkHookResults = (
  fiber: Fiber,
): Array<{ endpointName: string; data: unknown; status?: string; originalArgs?: unknown }> => {
  const results: Array<{
    endpointName: string;
    data: unknown;
    status?: string;
    originalArgs?: unknown;
  }> = [];
  let hook: { memoizedState?: unknown; next?: unknown } | null = fiber.memoizedState as
    | { memoizedState?: unknown; next?: unknown }
    | null;
  let guard = 0;
  while (hook && guard < 250) {
    guard += 1;
    const state = hook.memoizedState;
    if (isPlainObject(state)) {
      if (typeof state.endpointName === 'string' && 'data' in state) {
        results.push({
          endpointName: state.endpointName,
          data: state.data,
          status: typeof state.status === 'string' ? state.status : undefined,
          originalArgs: state.originalArgs,
        });
      }
      if (isPlainObject(state.data) && typeof state.data === 'object') {
        const nested = state as { data?: { endpointName?: string; data?: unknown; status?: string } };
        if (typeof nested.data?.endpointName === 'string') {
          results.push({
            endpointName: nested.data.endpointName,
            data: nested.data.data,
            status: typeof nested.data.status === 'string' ? nested.data.status : undefined,
          });
        }
      }
    }
    hook = (hook.next as typeof hook) ?? null;
  }

  for (const hookType of fiber._debugHookTypes ?? []) {
    const endpointName = hookTypeToEndpointName(hookType);
    if (!endpointName) {
      continue;
    }
    if (!results.some((item) => item.endpointName.toLowerCase() === endpointName.toLowerCase())) {
      results.push({ endpointName, data: undefined });
    }
  }

  return results;
};

const normalizeToken = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, '');

const endpointMatchesPropName = (endpointName: string, propName: string): boolean => {
  const endpoint = normalizeToken(endpointName);
  const prop = normalizeToken(propName);
  if (!prop || prop.length < 3) {
    return false;
  }
  if (endpoint.includes(prop)) {
    return true;
  }
  // scheduleItemList ↔ GetScheduleList
  const compactProp = prop.replace(/list$|data$|items?$|info$|result$/, '');
  return compactProp.length >= 4 && endpoint.includes(compactProp);
};

type WalkHit = { path: string; confidence: MatchConfidence };

const walkForValue = (
  root: unknown,
  target: unknown,
  maxDepth: number,
): WalkHit | null => {
  if (target === null || target === undefined) {
    return null;
  }
  if (root === target) {
    return { path: '', confidence: 'exact' };
  }
  if (typeof target !== 'object' && typeof target !== 'function') {
    return null;
  }

  const seen = new Set<unknown>();
  const queue: Array<{ value: unknown; path: string; depth: number }> = [
    { value: root, path: '', depth: 0 },
  ];

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (item.depth > maxDepth || item.value === null || item.value === undefined) {
      continue;
    }
    if (typeof item.value !== 'object' && typeof item.value !== 'function') {
      continue;
    }
    if (seen.has(item.value)) {
      continue;
    }
    seen.add(item.value);

    if (item.value === target) {
      return {
        path: item.path,
        confidence: item.path ? 'nested' : 'exact',
      };
    }

    if (Array.isArray(item.value)) {
      for (let index = 0; index < Math.min(item.value.length, 40); index += 1) {
        queue.push({
          value: item.value[index],
          path: item.path ? `${item.path}[${index}]` : `[${index}]`,
          depth: item.depth + 1,
        });
      }
      continue;
    }

    if (isPlainObject(item.value)) {
      for (const [key, child] of Object.entries(item.value)) {
        queue.push({
          value: child,
          path: item.path ? `${item.path}.${key}` : key,
          depth: item.depth + 1,
        });
      }
    }
  }

  return null;
};

const arrayOverlapScore = (propArray: unknown[], candidate: unknown[]): number => {
  if (propArray.length === 0 || candidate.length === 0) {
    return 0;
  }
  const candidateSet = new Set(candidate);
  let hits = 0;
  for (const item of propArray) {
    if (item && typeof item === 'object' && candidateSet.has(item)) {
      hits += 1;
    }
  }
  return hits / Math.max(propArray.length, 1);
};

const findArrayOverlapPath = (
  root: unknown,
  propArray: unknown[],
  preferredKey?: string,
  maxDepth = 5,
): WalkHit | null => {
  if (!Array.isArray(propArray) || propArray.length === 0) {
    return null;
  }

  let best: WalkHit | null = null;
  let bestScore = 0;
  const seen = new Set<unknown>();
  const queue: Array<{ value: unknown; path: string; depth: number; key?: string }> = [
    { value: root, path: '', depth: 0 },
  ];

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (item.depth > maxDepth || item.value === null || item.value === undefined) {
      continue;
    }
    if (typeof item.value !== 'object') {
      continue;
    }
    if (seen.has(item.value)) {
      continue;
    }
    seen.add(item.value);

    if (Array.isArray(item.value)) {
      const score = arrayOverlapScore(propArray, item.value);
      const keyBoost =
        preferredKey && (item.key === preferredKey || item.path.endsWith(`.${preferredKey}`))
          ? 0.25
          : 0;
      const total = score + keyBoost;
      if (score >= 0.5 && total > bestScore) {
        bestScore = total;
        best = { path: item.path || preferredKey || '[]', confidence: 'overlap' };
      }
      for (let index = 0; index < Math.min(item.value.length, 20); index += 1) {
        queue.push({
          value: item.value[index],
          path: item.path ? `${item.path}[${index}]` : `[${index}]`,
          depth: item.depth + 1,
        });
      }
      continue;
    }

    if (isPlainObject(item.value)) {
      for (const [key, child] of Object.entries(item.value)) {
        queue.push({
          value: child,
          path: item.path ? `${item.path}.${key}` : key,
          depth: item.depth + 1,
          key,
        });
      }
    }
  }

  return best;
};

export const matchValueToRtkQueries = (
  value: unknown,
  propName: string,
  queries: RtkQueryEntry[],
): RtkValueMatch | null => {
  let best: RtkValueMatch | null = null;
  const rank: Record<MatchConfidence, number> = {
    exact: 4,
    nested: 3,
    overlap: 2,
    heuristic: 1,
  };

  for (const entry of queries) {
    const direct = walkForValue(entry.data, value, 6);
    if (direct) {
      const next: RtkValueMatch = {
        entry,
        pathInData: direct.path || undefined,
        confidence: direct.confidence,
      };
      if (!best || rank[next.confidence] > rank[best.confidence]) {
        best = next;
      }
      if (next.confidence === 'exact') {
        return next;
      }
      continue;
    }

    if (Array.isArray(value)) {
      const overlap = findArrayOverlapPath(entry.data, value, propName);
      if (overlap) {
        const next: RtkValueMatch = {
          entry,
          pathInData: overlap.path,
          confidence: 'overlap',
        };
        if (!best || rank[next.confidence] > rank[best.confidence]) {
          best = next;
        }
      }
    }
  }

  if (best) {
    if (isDictionaryLikeApiData(best.entry.data)) {
      if (best.confidence !== 'exact') {
        return null;
      }
      const atPath = best.pathInData
        ? getValueAtPath(best.entry.data, best.pathInData)
        : best.entry.data;
      if (!valuesReferentiallyMatch(atPath, value)) {
        return null;
      }
    }
    return best;
  }

  // Name heuristic — last resort when copy/sort broke refs
  const named = queries.filter((entry) => endpointMatchesPropName(entry.endpointName, propName));
  if (named.length === 1) {
    return { entry: named[0]!, confidence: 'heuristic' };
  }
  if (named.length > 1 && Array.isArray(value)) {
    for (const entry of named) {
      const overlap = findArrayOverlapPath(entry.data, value, propName);
      if (overlap) {
        return { entry, pathInData: overlap.path, confidence: 'overlap' };
      }
    }
    return { entry: named[0]!, confidence: 'heuristic' };
  }
  if (named.length > 1) {
    return { entry: named[0]!, confidence: 'heuristic' };
  }

  return null;
};

export { findEntryByEndpointName, endpointMatchesPropName };

export const matchValueToHookResults = (
  value: unknown,
  propName: string,
  hooks: Array<{ endpointName: string; data: unknown; status?: string }>,
): RtkValueMatch | null => {
  const asEntries: RtkQueryEntry[] = hooks.map((hook, index) => ({
    reducerPath: 'hook',
    cacheKey: `hook_${index}_${hook.endpointName}`,
    endpointName: hook.endpointName,
    status: hook.status,
    data: hook.data,
  }));
  return matchValueToRtkQueries(value, propName, asEntries);
};

export const formatRtkLabel = (entry: RtkQueryEntry): string => {
  const status = entry.status && entry.status !== 'fulfilled' ? ` · ${entry.status}` : '';
  return `${entry.endpointName}${status}`;
};
