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
  return Object.values(slice.queries).some(
    (item) => isPlainObject(item) && typeof item.endpointName === 'string',
  );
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
        rememberReduxStore(hit);
        return hit;
      }
    }
    // React-Redux consumers keep the store on context._currentValue / _currentValue2
    let cursor = current.dependencies?.firstContext ?? null;
    let depGuard = 0;
    while (cursor && depGuard < 24) {
      depGuard += 1;
      const ctx = cursor.context as {
        _currentValue?: unknown;
        _currentValue2?: unknown;
      } | null;
      const hit =
        tryStore(ctx?._currentValue) ?? tryStore(ctx?._currentValue2);
      if (hit) {
        rememberReduxStore(hit);
        return hit;
      }
      cursor = cursor.next as typeof cursor;
    }

    // useContext / useSelector may leave `{ store, subscription }` on a hook slot
    let hook: { memoizedState?: unknown; next?: unknown } | null = current.memoizedState as
      | { memoizedState?: unknown; next?: unknown }
      | null;
    let hookGuard = 0;
    while (hook && hookGuard < 40) {
      hookGuard += 1;
      const hit = tryStore(hook.memoizedState);
      if (hit) {
        rememberReduxStore(hit);
        return hit;
      }
      hook = (hook.next as typeof hook) ?? null;
    }

    current = current.return;
  }
  return getRememberedReduxStore();
};

const REDUX_STORE_KEY = '__dataflowVizReduxStore__';

export const rememberReduxStore = (store: ReduxLikeStore): void => {
  (globalThis as typeof globalThis & { [REDUX_STORE_KEY]?: ReduxLikeStore })[REDUX_STORE_KEY] =
    store;
};

export const getRememberedReduxStore = (): ReduxLikeStore | null => {
  const store = (globalThis as typeof globalThis & { [REDUX_STORE_KEY]?: ReduxLikeStore })[
    REDUX_STORE_KEY
  ];
  if (
    store &&
    typeof store.getState === 'function' &&
    typeof store.dispatch === 'function'
  ) {
    return store;
  }
  return null;
};

/**
 * Walk fiber → root and collect API-shaped payloads still held in hooks.
 * RTK useQuery often leaves `{ status, data }` or even the response body
 * `{ result: [...] }` on memoizedState without `endpointName`.
 */
export const collectAncestorHookEntries = (fiber: Fiber | null): RtkQueryEntry[] => {
  const entries: RtkQueryEntry[] = [];
  const seen = new Set<string>();
  let current = fiber;
  let depth = 0;

  const push = (endpointName: string, data: unknown, status?: string, originalArgs?: unknown) => {
    if (data == null || !endpointName) {
      return;
    }
    const key = `${endpointName}:${depth}:${entries.length}`;
    if (seen.has(`${endpointName}:${depth}`)) {
      return;
    }
    seen.add(`${endpointName}:${depth}`);
    entries.push({
      reducerPath: 'fiber-hook',
      cacheKey: `fiber_hook_${endpointName}_${depth}_${key.length}`,
      endpointName,
      status,
      data,
      originalArgs,
    });
  };

  const looksLikeApiPayload = (value: unknown): boolean => {
    if (!isPlainObject(value)) {
      return false;
    }
    if (Array.isArray(value.result) && value.result.length > 0) {
      return true;
    }
    if (Array.isArray(value.data) && value.data.length > 0) {
      return true;
    }
    // RTK / MethodResult: `{ data: { result: [...] } }`
    if (
      isPlainObject(value.data) &&
      Array.isArray((value.data as { result?: unknown }).result) &&
      ((value.data as { result: unknown[] }).result.length > 0)
    ) {
      return true;
    }
    if (Array.isArray(value.items) && value.items.length > 0) {
      return true;
    }
    return false;
  };

  const guessEndpoint = (hookTypes: string[], depthIndex: number, hookIndex: number): string => {
    const fromType = hookTypes
      .map((item) => hookTypeToEndpointName(item))
      .find(
        (name): name is string =>
          !!name && /get|list|query|search|fetch|detail|coupon|package|product/i.test(name),
      );
    return fromType ?? `anonymousQuery_${depthIndex}_${hookIndex}`;
  };

  while (current && depth < 56) {
    const hooks = collectRtkHookResults(current);
    for (const hook of hooks) {
      push(hook.endpointName, hook.data, hook.status, hook.originalArgs);
    }

    let hook: { memoizedState?: unknown; next?: unknown } | null = current.memoizedState as
      | { memoizedState?: unknown; next?: unknown }
      | null;
    let hookGuard = 0;
    const hookTypes = current._debugHookTypes ?? [];
    while (hook && hookGuard < 250) {
      hookGuard += 1;
      const state = hook.memoizedState;

      // useMemo / useSyncExternalStore may store the query result object directly
      if (looksLikeApiPayload(state)) {
        push(guessEndpoint(hookTypes, depth, hookGuard), state);
      }

      if (isPlainObject(state)) {
        // Classic `{ data, status, endpointName? }`
        if (state.data != null && looksLikeApiPayload(state.data)) {
          const endpoint =
            typeof state.endpointName === 'string'
              ? state.endpointName
              : guessEndpoint(hookTypes, depth, hookGuard);
          push(
            endpoint,
            state.data,
            typeof state.status === 'string' ? state.status : undefined,
            state.originalArgs,
          );
        }
        // Some builds nest currentData / fulfilled
        if (state.currentData != null && looksLikeApiPayload(state.currentData)) {
          push(guessEndpoint(hookTypes, depth, hookGuard), state.currentData);
        }
      }

      // useRef({ current: queryResult })
      if (
        isPlainObject(state) &&
        'current' in state &&
        looksLikeApiPayload((state as { current?: unknown }).current)
      ) {
        push(guessEndpoint(hookTypes, depth, hookGuard), (state as { current: unknown }).current);
      }

      hook = (hook.next as typeof hook) ?? null;
    }

    current = current.return;
    depth += 1;
  }

  return entries;
};

/** BFS from React roots looking for a Redux Provider / store context. */
export const findReduxStoreFromRoots = (): ReduxLikeStore | null => {
  if (typeof document === 'undefined') {
    return null;
  }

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

  const nodes = [
    document.getElementById('__next'),
    document.getElementById('root'),
    document.body,
  ].filter((node): node is HTMLElement => !!node);

  for (const node of nodes) {
    const record = node as HTMLElement & Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!key.startsWith('__reactFiber') && !key.startsWith('__reactContainer')) {
        continue;
      }
      let fiber = record[key] as Fiber | null;
      if (fiber && typeof fiber === 'object' && 'current' in fiber) {
        fiber = (fiber as { current?: Fiber }).current ?? fiber;
      }
      if (!fiber) {
        continue;
      }
      let root: Fiber | null = fiber;
      let up = 0;
      while (root?.return && up < 100) {
        root = root.return;
        up += 1;
      }
      const queue: Fiber[] = root ? [root] : [fiber];
      const seen = new Set<Fiber>();
      let steps = 0;
      while (queue.length > 0 && steps < 2500) {
        steps += 1;
        const current = queue.shift()!;
        if (seen.has(current)) {
          continue;
        }
        seen.add(current);

        if (current.tag === ContextProvider) {
          const hit = tryStore(current.memoizedProps?.value);
          if (hit) {
            return hit;
          }
        }
        let cursor = current.dependencies?.firstContext ?? null;
        let depGuard = 0;
        while (cursor && depGuard < 16) {
          depGuard += 1;
          const hit = tryStore(cursor.context?._currentValue);
          if (hit) {
            return hit;
          }
          cursor = cursor.next as typeof cursor;
        }

        if (current.child) {
          queue.push(current.child);
        }
        if (current.sibling) {
          queue.push(current.sibling);
        }
      }
    }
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

  // Mapped DTO (copy/sort) — match by identifying fields, not reference
  if (isPlainObject(value) && !Array.isArray(value)) {
    const byFields = matchDtoFieldsToRtkQueries(value, queries);
    if (byFields) {
      return byFields;
    }
  }

  // Name heuristic — only entries that still have payload data.
  // Prefer list/get over download/mutation when prop is a short token like "coupon".
  const named = queries
    .filter(
      (entry) =>
        entry.data != null && endpointMatchesPropName(entry.endpointName, propName),
    )
    .sort(
      (left, right) =>
        scoreEndpointForDtoProp(right.endpointName) - scoreEndpointForDtoProp(left.endpointName),
    );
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
  if (named.length > 1 && isPlainObject(value)) {
    // Object prop + ambiguous name match is too weak (coupon → DownloadCoupon)
    return null;
  }
  if (named.length > 1) {
    return { entry: named[0]!, confidence: 'heuristic' };
  }

  return null;
};

const pickDtoString = (dto: Record<string, unknown>, keys: string[]): string | null => {
  for (const key of keys) {
    const value = dto[key];
    if (typeof value === 'string' && value.trim().length >= 2) {
      return value.trim();
    }
  }
  return null;
};

const scoreEndpointForDtoProp = (endpointName: string): number => {
  let score = 0;
  if (/list|get|query|fetch|search|detail/i.test(endpointName)) {
    score += 30;
  }
  if (/download|post|put|patch|delete|mutation|create|update|issue/i.test(endpointName)) {
    score -= 40;
  }
  return score;
};

/**
 * Match a mapped UI DTO (e.g. coupon card) to an API cache row by shared fields
 * when reference equality was broken by map/filter/useMemo.
 */
export const matchDtoFieldsToRtkQueries = (
  dto: Record<string, unknown>,
  queries: RtkQueryEntry[],
): RtkValueMatch | null => {
  const title = pickDtoString(dto, ['title', 'couponName', 'name', 'label', 'productName']);
  const code = pickDtoString(dto, ['couponCode', 'code', 'sku', 'productCode']);
  const productNo = typeof dto.productNo === 'number' ? dto.productNo : null;
  const discountPriceRaw =
    typeof dto.discountPrice === 'string'
      ? dto.discountPrice.replace(/,/g, '')
      : typeof dto.discountPrice === 'number'
        ? String(dto.discountPrice)
        : null;

  if (!title && !code && productNo == null && !discountPriceRaw) {
    return null;
  }

  let best: { entry: RtkQueryEntry; path: string; score: number } | null = null;

  const consider = (entry: RtkQueryEntry, path: string, record: Record<string, unknown>) => {
    let score = 0;
    const recordTitle =
      (typeof record.couponName === 'string' && record.couponName.trim()) ||
      (typeof record.title === 'string' && record.title.trim()) ||
      (typeof record.name === 'string' && record.name.trim()) ||
      (typeof record.productName === 'string' && record.productName.trim()) ||
      '';
    if (title && recordTitle) {
      if (recordTitle === title) {
        score += 120;
      } else if (
        title.length >= 8 &&
        (recordTitle.includes(title) || title.includes(recordTitle))
      ) {
        score += 110;
      } else if (title.length >= 12 && recordTitle.length >= 12) {
        // Shared distinctive head (ignore trailing marketing suffixes)
        const headLen = Math.min(16, title.length, recordTitle.length);
        if (title.slice(0, headLen) === recordTitle.slice(0, headLen)) {
          score += 100;
        }
      }
    }
    if (
      code &&
      (record.couponCode === code || record.code === code || record.sku === code)
    ) {
      score += 100;
    }
    if (productNo != null && record.productNo === productNo) {
      score += 35;
    }
    if (discountPriceRaw) {
      const amount =
        typeof record.discountAmount === 'number'
          ? record.discountAmount
          : typeof record.discountPrice === 'number'
            ? record.discountPrice
            : null;
      if (amount != null && String(amount) === discountPriceRaw) {
        score += 55;
      }
    }
    // title+discount or code alone is enough; discount alone is too weak
    if (score < 100) {
      return;
    }
    if (!best || score > best.score) {
      best = { entry, path, score };
    }
  };

  const walk = (entry: RtkQueryEntry, value: unknown, path: string, depth: number) => {
    if (depth > 8 || value == null) {
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < Math.min(value.length, 80); index += 1) {
        walk(entry, value[index], path ? `${path}[${index}]` : `[${index}]`, depth + 1);
      }
      return;
    }
    if (!isPlainObject(value)) {
      return;
    }
    consider(entry, path, value);
    for (const [key, child] of Object.entries(value)) {
      if (child && typeof child === 'object') {
        walk(entry, child, path ? `${path}.${key}` : key, depth + 1);
      }
    }
  };

  for (const entry of queries) {
    if (entry.data == null) {
      continue;
    }
    walk(entry, entry.data, '', 0);
  }

  const winner = best as { entry: RtkQueryEntry; path: string; score: number } | null;
  if (!winner) {
    return null;
  }
  return {
    entry: winner.entry,
    pathInData: winner.path || undefined,
    confidence: 'overlap',
  };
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
