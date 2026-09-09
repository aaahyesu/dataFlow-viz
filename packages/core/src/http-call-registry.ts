/**
 * Ring buffer of recent window.fetch calls + durable mutationId → HTTP path
 * map so TanStack mutations resolve to real API paths without host keys/meta.
 *
 * Registry state is on `globalThis` so duplicate package evaluations
 * (Windows junction + Next transpilePackages) share one buffer.
 */

import { listRegisteredQueryClients } from './query-client-registry';

export type RecentHttpCall = {
  method: string;
  url: string;
  /** Pathname only, e.g. /api/catalog/search */
  path: string;
  body?: string;
  /** Raw response text (optional) for correlating mutation.state.data */
  responseBody?: string;
  at: number;
};

const MAX_ENTRIES = 128;
const DEFAULT_MAX_AGE_MS = 5 * 60_000;
const MAX_RESPONSE_CHARS = 512_000;
const HTTP_STATE_KEY = '__dataflowVizHttpRegistry__';

type HttpRegistryState = {
  calls: RecentHttpCall[];
  mutationHttpPaths: Map<number, string>;
};

const getHttpState = (): HttpRegistryState => {
  const root = globalThis as typeof globalThis & {
    [HTTP_STATE_KEY]?: HttpRegistryState;
  };
  if (!root[HTTP_STATE_KEY]) {
    root[HTTP_STATE_KEY] = {
      calls: [],
      mutationHttpPaths: new Map(),
    };
  }
  return root[HTTP_STATE_KEY];
};

/**
 * Analytics / telemetry / beacon endpoints — never treat as business API origin.
 * Host-agnostic deny list (path or host substring).
 */
export const isNoiseHttpUrl = (urlOrPath: string): boolean => {
  const value = urlOrPath.toLowerCase();
  return (
    /\/g\/collect(\?|$)/.test(value) ||
    /\/j\/collect(\?|$)/.test(value) ||
    value.includes('google-analytics.com') ||
    value.includes('googletagmanager.com') ||
    value.includes('googleadservices.com') ||
    value.includes('doubleclick.net') ||
    value.includes('facebook.com/tr') ||
    value.includes('connect.facebook.net') ||
    value.includes('hotjar.com') ||
    value.includes('segment.io') ||
    value.includes('segment.com') ||
    value.includes('mixpanel.com') ||
    value.includes('amplitude.com') ||
    value.includes('sentry.io') ||
    value.includes('clarity.ms') ||
    value.includes('newrelic.com') ||
    value.includes('/collect?') ||
    /\/(collect|beacon|pixel|track|telemetry)(\/|\?|$)/.test(value)
  );
};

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

/** Strong body match only — no substring guessing (avoids GA beacon false hits). */
const bodyMatches = (callBody: string | undefined, candidates: unknown[]): boolean => {
  if (!callBody || candidates.length === 0) {
    return false;
  }
  const parsedCall = tryParseJson(callBody);
  return candidates.some((candidate) => {
    if (typeof candidate === 'string') {
      return callBody === candidate;
    }
    if (parsedCall !== undefined) {
      return deepEqual(parsedCall, candidate);
    }
    const asString = stableStringify(candidate);
    return asString != null && callBody === asString;
  });
};

/** Exact response equality only (no deep contains — too loose for beacons). */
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

export const rememberMutationHttpPath = (mutationId: number, path: string): void => {
  if (!path || path === '/' || isNoiseHttpUrl(path)) {
    return;
  }
  getHttpState().mutationHttpPaths.set(mutationId, path);
};

export const getMutationHttpPath = (mutationId: number): string | undefined => {
  const paths = getHttpState().mutationHttpPaths;
  const path = paths.get(mutationId);
  if (path && isNoiseHttpUrl(path)) {
    paths.delete(mutationId);
    return undefined;
  }
  return path;
};

type MutationCacheLike = {
  getAll: () => Array<{
    mutationId: number;
    state?: { data?: unknown; variables?: unknown; status?: string };
  }>;
};

type QueryClientWithMutations = {
  getMutationCache?: () => MutationCacheLike;
};

const stampMatchingMutations = (call: RecentHttpCall): void => {
  if (!call.path || call.path === '/' || isNoiseHttpUrl(call.url) || isNoiseHttpUrl(call.path)) {
    return;
  }
  for (const client of listRegisteredQueryClients()) {
    const typed = client as QueryClientWithMutations;
    let mutations: ReturnType<MutationCacheLike['getAll']> = [];
    try {
      mutations = typed.getMutationCache?.().getAll() ?? [];
    } catch {
      continue;
    }
    for (const mutation of mutations) {
      const variables = mutation.state?.variables;
      const data = mutation.state?.data;
      // Prefer strong body match; response exact match as secondary.
      if (
        bodyMatches(call.body, mutationBodyCandidates(variables)) ||
        responseMatches(call, data)
      ) {
        rememberMutationHttpPath(mutation.mutationId, call.path);
      }
    }
  }
};

export const registerHttpCall = (input: {
  method: string;
  url: string;
  body?: string;
  responseBody?: string;
  at?: number;
}): RecentHttpCall | null => {
  if (isNoiseHttpUrl(input.url)) {
    return null;
  }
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
  if (isNoiseHttpUrl(entry.path)) {
    return null;
  }
  const state = getHttpState();
  state.calls.push(entry);
  while (state.calls.length > MAX_ENTRIES) {
    state.calls.shift();
  }
  stampMatchingMutations(entry);
  return entry;
};

export const listRecentHttpCalls = (): readonly RecentHttpCall[] => getHttpState().calls;

export const clearHttpCallRegistry = (): void => {
  const state = getHttpState();
  state.calls.length = 0;
  state.mutationHttpPaths.clear();
};

/**
 * Resolve a mutation to a recent fetch via strong body/response match only.
 * No "single POST leftover" fallback — that wrongly picked /g/collect.
 */
export const findHttpCallForMutation = (
  variables: unknown,
  options?: { maxAgeMs?: number; now?: number; data?: unknown },
): RecentHttpCall | null => {
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options?.now ?? Date.now();
  const recent = getHttpState().calls.filter(
    (call) =>
      now - call.at <= maxAgeMs &&
      !isNoiseHttpUrl(call.url) &&
      !isNoiseHttpUrl(call.path),
  );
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

  return null;
};

/** Display label for UI: path when available, else method + truncated url. */
export const formatHttpCallEndpoint = (call: RecentHttpCall): string => {
  if (call.path && call.path !== '/') {
    return call.path;
  }
  return `${call.method} ${call.url}`.slice(0, 120);
};

/**
 * Resolve a REST-style path for query/cache data shown in the inspect UI.
 * Prefers exact response match, then path-segment ⊆ endpointName (RTK codegen).
 */
export const findHttpPathForQuery = (
  options: {
    data?: unknown;
    endpointName?: string;
    originalArgs?: unknown;
    maxAgeMs?: number;
    now?: number;
  } = {},
): string | null => {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const recent = getHttpState().calls.filter(
    (call) =>
      now - call.at <= maxAgeMs &&
      !isNoiseHttpUrl(call.url) &&
      !isNoiseHttpUrl(call.path) &&
      !!call.path &&
      call.path !== '/',
  );
  if (recent.length === 0) {
    return null;
  }

  if (options.data != null) {
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const call = recent[index];
      if (call && responseMatches(call, options.data)) {
        return call.path;
      }
    }
  }

  if (options.originalArgs != null) {
    const candidates = mutationBodyCandidates(options.originalArgs);
    // Also match query-string-ish args: productNo=111
    const argText = stableStringify(options.originalArgs);
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const call = recent[index];
      if (!call) {
        continue;
      }
      if (bodyMatches(call.body, candidates)) {
        return call.path;
      }
      if (argText && call.url.includes(argText.replace(/^\{|\}$/g, ''))) {
        // weak — skip
      }
      // originalArgs { productNo: 123456 } ↔ URL ?productNo=123456
      if (
        options.originalArgs &&
        typeof options.originalArgs === 'object' &&
        !Array.isArray(options.originalArgs)
      ) {
        const record = options.originalArgs as Record<string, unknown>;
        const entries = Object.entries(record).filter(
          ([, value]) => value !== null && value !== undefined && String(value).length > 0,
        );
        if (
          entries.length > 0 &&
          entries.every(([key, value]) => {
            const needle = `${key}=${encodeURIComponent(String(value))}`;
            const alt = `${key}=${String(value)}`;
            return call.url.includes(needle) || call.url.includes(alt);
          })
        ) {
          return call.path;
        }
      }
    }
  }

  if (options.endpointName) {
    const compactEndpoint = options.endpointName.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (compactEndpoint.length >= 6) {
      for (let index = recent.length - 1; index >= 0; index -= 1) {
        const call = recent[index];
        if (!call) {
          continue;
        }
        const segment = call.path.split('/').filter(Boolean).pop() ?? '';
        const compactSeg = segment.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (
          compactSeg.length >= 6 &&
          (compactEndpoint.includes(compactSeg) || compactSeg.includes(compactEndpoint))
        ) {
          return call.path;
        }
      }
    }
  }

  return null;
};

/** Hook / anonymous / telemetry labels are not real business API endpoints. */
export const isWeakApiEndpointLabel = (label: string | undefined): boolean => {
  if (!label) {
    return true;
  }
  if (/^mutation[_#]?\d+$/i.test(label)) {
    return true;
  }
  if (/^use[A-Z]/.test(label) || /\.use[A-Z]/.test(label)) {
    return true;
  }
  if (isNoiseHttpUrl(label)) {
    return true;
  }
  return false;
};
