/**
 * Ring buffer of recent window.fetch calls so TanStack mutations can be
 * labeled with the real HTTP path without host mutationKey/meta.
 */

export type RecentHttpCall = {
  method: string;
  url: string;
  /** Pathname only, e.g. /api/catalog/items */
  path: string;
  body?: string;
  /** Raw response text (optional) for correlating mutation.state.data */
  responseBody?: string;
  at: number;
};

const MAX_ENTRIES = 48;
const DEFAULT_MAX_AGE_MS = 60_000;
const MAX_RESPONSE_CHARS = 512_000;

const calls: RecentHttpCall[] = [];

const toPath = (url: string): string => {
  try {
    return new URL(url, 'http://local.invalid').pathname;
  } catch {
    const match = url.match(/https?:\/\/[^/]+(\/[^?#]*)/i);
    return match?.[1] ?? url;
  }
};

const tryParseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const deepEqual = (left: unknown, right: unknown): boolean => {
  if (left === right) {
    return true;
  }
  if (left == null || right == null) {
    return left === right;
  }
  if (typeof left !== typeof right) {
    return false;
  }
  if (typeof left !== 'object') {
    return false;
  }
  if (Array.isArray(left) !== Array.isArray(right)) {
    return false;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(rightRecord, key) &&
      deepEqual(leftRecord[key], rightRecord[key]),
  );
};

const stableStringify = (value: unknown): string | undefined => {
  if (value == null) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
};

/** Bodies worth comparing against fetch init.body for a mutation's variables. */
export const mutationBodyCandidates = (variables: unknown): unknown[] => {
  const out: unknown[] = [];
  const push = (value: unknown) => {
    if (value == null) {
      return;
    }
    if (typeof value === 'string' && (value === '' || value === '{}' || value === 'null')) {
      return;
    }
    if (!out.includes(value)) {
      out.push(value);
    }
  };

  push(variables);
  if (variables && typeof variables === 'object' && !Array.isArray(variables)) {
    const record = variables as Record<string, unknown>;
    if ('body' in record) {
      push(record.body);
    }
    if ('data' in record) {
      push(record.data);
    }
    if ('payload' in record) {
      push(record.payload);
    }
  }
  return out;
};

const bodyMatches = (callBody: string | undefined, candidates: unknown[]): boolean => {
  if (!callBody || candidates.length === 0) {
    return false;
  }
  const parsedCall = tryParseJson(callBody);
  return candidates.some((candidate) => {
    if (typeof candidate === 'string') {
      return callBody === candidate || callBody.includes(candidate);
    }
    if (parsedCall !== undefined) {
      return deepEqual(parsedCall, candidate);
    }
    const asString = stableStringify(candidate);
    return asString != null && (callBody === asString || callBody.includes(asString));
  });
};

const responseMatches = (call: RecentHttpCall, data: unknown): boolean => {
  if (data == null || !call.responseBody) {
    return false;
  }
  const parsed = tryParseJson(call.responseBody);
  if (parsed === undefined) {
    return false;
  }
  return deepEqual(parsed, data);
};

export const registerHttpCall = (input: {
  method: string;
  url: string;
  body?: string;
  responseBody?: string;
  at?: number;
}): RecentHttpCall => {
  const responseBody =
    input.responseBody && input.responseBody.length > MAX_RESPONSE_CHARS
      ? undefined
      : input.responseBody;
  const entry: RecentHttpCall = {
    method: input.method.toUpperCase(),
    url: input.url,
    path: toPath(input.url),
    body: input.body,
    responseBody,
    at: input.at ?? Date.now(),
  };
  calls.push(entry);
  while (calls.length > MAX_ENTRIES) {
    calls.shift();
  }
  return entry;
};

export const listRecentHttpCalls = (): readonly RecentHttpCall[] => calls;

export const clearHttpCallRegistry = (): void => {
  calls.length = 0;
};

/**
 * Resolve a mutation to a recent fetch: body match → response data match →
 * single non-GET in the window (last resort).
 */
export const findHttpCallForMutation = (
  variables: unknown,
  options?: { maxAgeMs?: number; now?: number; data?: unknown },
): RecentHttpCall | null => {
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options?.now ?? Date.now();
  const recent = calls.filter((call) => now - call.at <= maxAgeMs);
  if (recent.length === 0) {
    return null;
  }

  const candidates = mutationBodyCandidates(variables);
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const call = recent[index];
    if (call && bodyMatches(call.body, candidates)) {
      return call;
    }
  }

  if (options?.data != null) {
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const call = recent[index];
      if (call && responseMatches(call, options.data)) {
        return call;
      }
    }
  }

  const writes = recent.filter((call) => call.method !== 'GET' && call.method !== 'HEAD');
  if (writes.length === 1) {
    return writes[0] ?? null;
  }
  return null;
};

/** Display label for UI: path when available, else method + truncated url. */
export const formatHttpCallEndpoint = (call: RecentHttpCall): string => {
  if (call.path && call.path !== '/') {
    return call.path;
  }
  return `${call.method} ${call.url}`.slice(0, 120);
};
