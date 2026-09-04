/** Minimal React Fiber typings for unofficial walk (DevTools-style). */

export type Fiber = {
  tag: number;
  key: string | null;
  elementType: unknown;
  type: unknown;
  stateNode: unknown;
  return: Fiber | null;
  child: Fiber | null;
  sibling: Fiber | null;
  index: number;
  ref: unknown;
  pendingProps: Record<string, unknown> | null;
  memoizedProps: Record<string, unknown> | null;
  memoizedState: unknown;
  updateQueue: unknown;
  dependencies: {
    firstContext: {
      context: { displayName?: string; _currentValue?: unknown };
      next: unknown;
    } | null;
  } | null;
  mode: number;
  flags: number;
  lanes: number;
  childLanes: number;
  alternate: Fiber | null;
  actualDuration?: number;
  actualStartTime?: number;
  selfBaseDuration?: number;
  treeBaseDuration?: number;
  _debugSource?: {
    fileName: string;
    lineNumber: number;
    columnNumber?: number;
  } | null;
  /** React 19+: Error whose stack replaces `_debugSource` for owner/location */
  _debugStack?: Error | null;
  _debugOwner?: Fiber | null;
  _debugHookTypes?: string[] | null;
};

export const FunctionComponent = 0;
export const ClassComponent = 1;
export const HostRoot = 3;
export const HostComponent = 5;
export const HostText = 6;
export const Fragment = 7;
export const ContextProvider = 10;
export const ContextConsumer = 9;
export const ForwardRef = 11;
export const MemoComponent = 14;
export const SimpleMemoComponent = 15;
