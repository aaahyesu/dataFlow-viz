/**
 * Host apps / adapters register TanStack QueryClient instances here so
 * @dataflow-viz/react can walk response `data` without depending on the adapter.
 */

type QueryClientLike = {
  getQueryCache: () => { getAll: () => unknown[] };
};

const clients = new Set<QueryClientLike>();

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
  clients.add(client);
  return () => {
    clients.delete(client);
  };
};

export const listRegisteredQueryClients = (): QueryClientLike[] => Array.from(clients);

export const clearRegisteredQueryClients = (): void => {
  clients.clear();
};
