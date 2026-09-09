import {
  isNoiseHttpUrl,
  registerHttpCall,
  type AdapterApi,
  type DataflowAdapter,
} from '@dataflow-viz/core';

import { ensureXhrCapture } from './xhr';

export type FetchAdapterOptions = {
  /** Only track URLs matching at least one pattern (string includes or RegExp) */
  include?: Array<string | RegExp>;
  /** Drop URLs matching any pattern */
  exclude?: Array<string | RegExp>;
  /** Keep completed requests for this many ms (default 8000) */
  retainMs?: number;
  id?: string;
};

export { ensureXhrCapture } from './xhr';

const matches = (url: string, patterns: Array<string | RegExp> = []): boolean => {
  if (patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => {
    if (typeof pattern === 'string') {
      return url.includes(pattern);
    }
    return pattern.test(url);
  });
};

const toUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
};

/**
 * openapi-fetch calls `fetch(request)` with a Request (body on the Request, not init).
 * Clone before reading so the real fetch still has an unread body.
 */
const extractRequestBody = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<string | undefined> => {
  const raw = init?.body;
  if (typeof raw === 'string') {
    return raw;
  }
  if (typeof URLSearchParams !== 'undefined' && raw instanceof URLSearchParams) {
    return raw.toString();
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    try {
      const contentType = input.headers.get('content-type') ?? '';
      if (
        contentType.includes('application/json') ||
        contentType.includes('text/') ||
        contentType === ''
      ) {
        const text = await input.clone().text();
        return text.length > 0 ? text : undefined;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
};

let fetchSeq = 0;

// Patch XHR early on import (axios default adapter uses XMLHttpRequest).
if (typeof globalThis !== 'undefined') {
  ensureXhrCapture();
}

/**
 * Patches `window.fetch` and registers in-flight / recent requests as source nodes.
 * Completed calls are recorded in the core HTTP registry (url + body + response)
 * so unnamed TanStack mutations resolve to a real API path without host changes.
 * Axios-style XHR traffic is captured via `ensureXhrCapture`.
 */
export const fetchAdapter = (options: FetchAdapterOptions = {}): DataflowAdapter => {
  const id = options.id ?? 'fetch';
  const retainMs = options.retainMs ?? 8000;

  return {
    id,
    start: (api: AdapterApi) => {
      ensureXhrCapture();

      if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
        return () => {};
      }

      const originalFetch = window.fetch.bind(window);
      const timers = new Map<string, number>();

      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = toUrl(input);
        if (options.include && options.include.length > 0 && !matches(url, options.include)) {
          return originalFetch(input, init);
        }
        if (matches(url, options.exclude) || isNoiseHttpUrl(url)) {
          return originalFetch(input, init);
        }

        fetchSeq += 1;
        const sourceId = `fetch_${fetchSeq}`;
        const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const label = `${method} ${url}`;
        const body = await extractRequestBody(input, init);

        api.upsertSource({
          id: sourceId,
          kind: 'fetch',
          label,
          status: 'pending',
          meta: { url, method },
        });

        try {
          const response = await originalFetch(input, init);
          let responseBody: string | undefined;
          try {
            responseBody = await response.clone().text();
          } catch {
            responseBody = undefined;
          }
          registerHttpCall({ method, url, body, responseBody });

          api.upsertSource({
            id: sourceId,
            kind: 'fetch',
            label,
            status: response.ok ? 'success' : 'error',
            meta: { url, method, statusCode: response.status },
          });
          const timer = window.setTimeout(() => {
            api.removeSource(sourceId);
            timers.delete(sourceId);
          }, retainMs);
          timers.set(sourceId, timer);
          return response;
        } catch (error) {
          registerHttpCall({ method, url, body });
          api.upsertSource({
            id: sourceId,
            kind: 'fetch',
            label,
            status: 'error',
            meta: { url, method },
          });
          const timer = window.setTimeout(() => {
            api.removeSource(sourceId);
            timers.delete(sourceId);
          }, retainMs);
          timers.set(sourceId, timer);
          throw error;
        }
      };

      return () => {
        window.fetch = originalFetch;
        for (const timer of timers.values()) {
          window.clearTimeout(timer);
        }
        timers.clear();
      };
    },
  };
};
