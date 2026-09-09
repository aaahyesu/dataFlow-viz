/**
 * Host apps / adapters register TanStack QueryClient instances here so
 * @dataflow-viz/react can walk response `data` without depending on the adapter.
 *
 * Clients set lives on `globalThis` to survive duplicate package evaluations.
 */

type QueryClientLike = {
  getQueryCache: () => { getAll: () => unknown[] };
};

const CLIENTS_KEY = '__dataflowVizQueryClients__';

const getClients = (): Set<QueryClientLike> => {
  const root = globalThis as typeof globalThis & {
    [CLIENTS_KEY]?: Set<QueryClientLike>;
  };
  if (!root[CLIENTS_KEY]) {
    root[CLIENTS_KEY] = new Set();
  }
  return root[CLIENTS_KEY];
};

const isQueryClientLike = (value: unknown): value is QueryClientLike => {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Partial<QueryClientLike>;
  return typeof candidate.getQueryCache === 'function';
};

export const registerQueryClient = (client: unknown): (() => void) => {
  if (!isQueryClientLike(client)) {
    return () => {};
  }
  const clients = getClients();
  clients.add(client);
  return () => {
    clients.delete(client);
  };
};

export const listRegisteredQueryClients = (): QueryClientLike[] => Array.from(getClients());

export const clearRegisteredQueryClients = (): void => {
  getClients().clear();
};
