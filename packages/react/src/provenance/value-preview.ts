/** API response / props 값 미리보기 (민감정보·대용량 방지) */

import { walkValueForTextScored } from './text-match';

export const getValueAtPath = (root: unknown, path: string): unknown => {
  if (!path || path === '.') {
    return root;
  }
  let current: unknown = root;
  const tokens = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  for (const token of tokens) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = Number(token);
      if (!Number.isInteger(index)) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[token];
      continue;
    }
    return undefined;
  }
  return current;
};

export const previewValue = (value: unknown, maxLen = 96): string => {
  if (value === null) {
    return 'null';
  }
  if (value === undefined) {
    return 'undefined';
  }
  if (typeof value === 'string') {
    const trimmed = value.replace(/\s+/g, ' ').trim();
    if (trimmed.length <= maxLen) {
      return `"${trimmed}"`;
    }
    return `"${trimmed.slice(0, maxLen)}…"`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]';
    }
    const first = previewValue(value[0], Math.min(48, maxLen));
    return `Array(${value.length}) · [0]=${first}`;
  }
  if (typeof value === 'object') {
    let keys: string[] = [];
    try {
      keys = Object.keys(value as object);
    } catch {
      return '[object]';
    }
    if (keys.length === 0) {
      return '{}';
    }
    const shown = keys.slice(0, 6).join(', ');
    return `{ ${shown}${keys.length > 6 ? ', …' : ''} }`;
  }
  return String(value);
};

export const findPathForTextInValue = (
  root: unknown,
  needle: string,
  maxDepth = 6,
): string | null => {
  const hit = walkValueForTextScored(root, needle, '', 0, maxDepth);
  if (!hit || hit.score < 150) {
    return null;
  }
  return hit.path;
};
