import type { Fiber } from '../fiber/types';
import { getFiberId } from '../fiber/snapshot';
import { isFrameworkContextName } from '../flow/trace';
import { isOpaqueRuntimeKey, isOpaqueRuntimeValue } from './text-match';

export type BagRelayHit = {
  kind: 'context' | 'state';
  label: string;
  path: string;
  viaComponentId: string;
  viaComponentName: string;
  confidence: 'exact' | 'nested';
};

const ID_LIKE_KEYS = ['id', 'pnum', 'pcode', 'code', 'key', 'uuid', 'productCode'];

/** Reference or stable id-field equality (list item in parent state/context). */
export const valuesReferentiallyMatch = (left: unknown, right: unknown): boolean => {
  if (left === right) {
    return true;
  }
  if (left == null || right == null) {
    return false;
  }
  if (typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  for (const key of ID_LIKE_KEYS) {
    const leftValue = leftRecord[key];
    const rightValue = rightRecord[key];
    if (
      leftValue != null &&
      rightValue != null &&
      leftValue === rightValue &&
      (typeof leftValue === 'string' || typeof leftValue === 'number')
    ) {
      return true;
    }
  }
  return false;
};

export const findValueReferencePath = (
  root: unknown,
  target: unknown,
  path = '',
  depth = 0,
  maxDepth = 7,
): string | null => {
  if (depth > maxDepth || target == null || target === undefined) {
    return null;
  }
  if (valuesReferentiallyMatch(root, target)) {
    return path || 'value';
  }

  if (Array.isArray(root)) {
    for (let index = 0; index < Math.min(root.length, 120); index += 1) {
      const childPath = path ? `${path}[${index}]` : `[${index}]`;
      const hit = findValueReferencePath(root[index], target, childPath, depth + 1, maxDepth);
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  if (root && typeof root === 'object' && !isOpaqueRuntimeValue(root)) {
    for (const [key, child] of Object.entries(root as Record<string, unknown>)) {
      if (isOpaqueRuntimeKey(key) || isOpaqueRuntimeValue(child)) {
        continue;
      }
      const childPath = path ? `${path}.${key}` : key;
      const hit = findValueReferencePath(child, target, childPath, depth + 1, maxDepth);
      if (hit) {
        return hit;
      }
    }
  }

  return null;
};

const isHookPlumbingState = (state: unknown): boolean => {
  if (state == null || typeof state !== 'object') {
    return false;
  }
  if (Array.isArray(state)) {
    return false;
  }
  const record = state as Record<string, unknown>;
  // useEffect / useLayoutEffect linked list cell
  if ('deps' in record && ('create' in record || 'destroy' in record || 'tag' in record)) {
    return true;
  }
  // useReducer / queue update queue cell
  if ('queue' in record && 'memoizedState' in record) {
    return true;
  }
  return false;
};

/** Unwrap useMemo/useCallback cell `[value, deps]` → value only. */
const unwrapHookMemoizedState = (state: unknown): unknown[] => {
  if (isHookPlumbingState(state)) {
    return [];
  }
  if (Array.isArray(state) && state.length === 2 && Array.isArray(state[1])) {
    const value = state[0];
    if (value !== undefined && value !== null && typeof value === 'object') {
      return [value];
    }
    return [];
  }
  if (state !== undefined && state !== null && (typeof state === 'object' || Array.isArray(state))) {
    return [state];
  }
  return [];
};

const collectHookStateValues = (fiber: Fiber): unknown[] => {
  const values: unknown[] = [];
  let hook: { memoizedState?: unknown; next?: unknown } | null = fiber.memoizedState as
    | { memoizedState?: unknown; next?: unknown }
    | null;
  let guard = 0;
  while (hook && guard < 80) {
    guard += 1;
    values.push(...unwrapHookMemoizedState(hook.memoizedState));
    hook = hook.next as typeof hook;
  }
  return values;
};

const readContextBags = (
  fiber: Fiber,
): Array<{ name: string; value: unknown }> => {
  const bags: Array<{ name: string; value: unknown }> = [];
  let cursor = fiber.dependencies?.firstContext ?? null;
  let guard = 0;
  while (cursor && guard < 24) {
    guard += 1;
    const name = cursor.context.displayName || 'Context';
    if (!isFrameworkContextName(name)) {
      bags.push({ name, value: cursor.context._currentValue });
    }
    cursor = cursor.next as typeof cursor;
  }
  return bags;
};

/**
 * Find where a prop value lives in ancestor hook state or context bags (by reference / id).
 * Host-agnostic: works for useState arrays, context provider value objects, etc.
 */
export const collectBagRelayHits = (
  propValue: unknown,
  ancestors: Array<{ id: string; name: string; fiber: Fiber | null }>,
  consumerFiber: Fiber | null,
): BagRelayHit[] => {
  if (propValue == null) {
    return [];
  }

  const hits: BagRelayHit[] = [];
  const seen = new Set<string>();

  const tryBag = (
    kind: BagRelayHit['kind'],
    label: string,
    bag: unknown,
    prefix: string,
    viaId: string,
    viaName: string,
  ) => {
    const path = findValueReferencePath(bag, propValue, '', 0, 8);
    if (!path) {
      return;
    }
    // Reject Next/React hook plumbing paths (deps → page component tree, etc.)
    if (/\.(deps|next|queue|baseQueue)(\.|$|\[)/.test(path) || /components\.\//.test(path)) {
      return;
    }
    const fullPath = `${prefix}.${path}`;
    const key = `${kind}:${viaId}:${fullPath}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    hits.push({
      kind,
      label,
      path: fullPath,
      viaComponentId: viaId,
      viaComponentName: viaName,
      confidence: path.includes('[') ? 'nested' : 'exact',
    });
  };

  if (consumerFiber) {
    const consumerId = getFiberId(consumerFiber);
    const consumerName = labelFromFiber(consumerFiber);
    for (const bag of readContextBags(consumerFiber)) {
      tryBag('context', bag.name, bag.value, 'context', consumerId, consumerName);
    }
  }

  for (const ancestor of ancestors) {
    if (!ancestor.fiber) {
      continue;
    }
    for (const bag of readContextBags(ancestor.fiber)) {
      tryBag('context', bag.name, bag.value, 'context', ancestor.id, ancestor.name);
    }
    const hookStates = collectHookStateValues(ancestor.fiber);
    for (let index = 0; index < hookStates.length; index += 1) {
      tryBag(
        'state',
        ancestor.name,
        hookStates[index],
        `state[${index}]`,
        ancestor.id,
        ancestor.name,
      );
    }
  }

  return hits;
};

const labelFromFiber = (fiber: Fiber): string => {
  const type = fiber.type as { displayName?: string; name?: string } | null;
  if (type && typeof type === 'object') {
    return type.displayName || type.name || 'Component';
  }
  return 'Component';
};
