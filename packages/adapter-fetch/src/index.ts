import {
  registerHttpCall,
  type AdapterApi,
  type DataflowAdapter,
} from '@dataflow-viz/core';

export type FetchAdapterOptions = {
  /** Only track URLs matching at least one pattern (string includes or RegExp) */
  include?: Array<string | RegExp>;
  /** Drop URLs matching any pattern */
  exclude?: Array<string | RegExp>;
  /** Keep completed requests for this many ms (default 8000) */
  retainMs?: number;
  id?: string;
};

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

const extractRequestBody = (input: RequestInfo | URL, init?: RequestInit): string | undefined => {
  const raw = init?.body;
  if (typeof raw === 'string') {
    return raw;
  }
  if (typeof URLSearchParams !== 'undefined' && raw instanceof URLSearchParams) {
    return raw.toString();
  }
  void input;
  return undefined;
};

let fetchSeq = 0;

/**
 * Patches `window.fetch` and registers in-flight / recent requests as source nodes.
 * Completed calls are recorded in the core HTTP registry (url + body + response)
 * so unnamed TanStack mutations resolve to a real API path without host changes.
 */
export const fetchAdapter = (options: FetchAdapterOptions = {}): DataflowAdapter => {
  const id = options.id ?? 'fetch';
  const retainMs = options.retainMs ?? 8000;

  return {
    id,
    start: (api: AdapterApi) => {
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
        if (matches(url, options.exclude)) {
          return originalFetch(input, init);
        }

        fetchSeq += 1;
        const sourceId = `fetch_${fetchSeq}`;
        const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const label = `${method} ${url}`;
        const body = extractRequestBody(input, init);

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
