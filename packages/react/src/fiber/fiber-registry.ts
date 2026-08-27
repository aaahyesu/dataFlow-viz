import type { Fiber } from './types';

const fibersById = new Map<string, WeakRef<Fiber>>();

export const clearFiberRegistry = (): void => {
  fibersById.clear();
};

export const registerFiber = (id: string, fiber: Fiber): void => {
  fibersById.set(id, new WeakRef(fiber));
};

export const getFiberById = (id: string): Fiber | null => {
  const ref = fibersById.get(id);
  if (!ref) {
    return null;
  }
  const fiber = ref.deref();
  if (!fiber) {
    fibersById.delete(id);
    return null;
  }
  return fiber;
};

export const listRegisteredFibers = (): Fiber[] => {
  const fibers: Fiber[] = [];
  for (const [id, ref] of fibersById) {
    const fiber = ref.deref();
    if (!fiber) {
      fibersById.delete(id);
      continue;
    }
    fibers.push(fiber);
  }
  return fibers;
};
