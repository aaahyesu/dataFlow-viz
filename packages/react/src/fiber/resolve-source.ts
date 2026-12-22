import type { Fiber } from '../fiber/types';
import type { DebugSourceLocation } from '../provenance/value-trace';

/**
 * React 19 removed Fiber._debugSource. DevTools resolves location from
 * `_debugStack` (Error) and/or a stack frame captured from the component function.
 */

const FILE_IN_PAREN = /\((.+?):(\d+):(\d+)\)$/;
const FILE_AT_PREFIX = /(?:^|\s)at (?:.+?\s+)?(?:async\s+)?(.+?):(\d+):(\d+)$/;
const FILE_FIREFOX = /@(.+?):(\d+):(\d+)$/;

/**
 * React / bundler runtime frames, not the component's own code.
 * Vite dev serves React from `/node_modules/.vite/deps/react_jsx-dev-runtime.js`,
 * so the top frame of `_debugStack` is `jsxDEV` there: skip it and take the caller.
 */
const RUNTIME_FRAME =
  /[/\\]node_modules[/\\]|[/\\]\.vite[/\\]|(?:^|[/\\])deps[/\\]|react[_-]jsx-(?:dev-)?runtime|react-dom|react\.(?:development|production)|(?:^|[/\\])scheduler[/\\]/i;

export const isRuntimeFramePath = (file: string): boolean => RUNTIME_FRAME.test(file);

const isUsefulSourcePath = (file: string): boolean => {
  if (!file || file === '<anonymous>') {
    return false;
  }
  if (/^\[native code\]/i.test(file)) {
    return false;
  }
  if (isRuntimeFramePath(file)) {
    return false;
  }
  return (
    /\.(tsx?|jsx?|mjs|cjs)(\?|$)/i.test(file) ||
    file.includes('webpack-internal:') ||
    file.includes('webpack://') ||
    file.includes('/_next/') ||
    /^\([^)]+\)\//.test(file) ||
    /^[A-Za-z]:\\/.test(file) ||
    file.startsWith('/') ||
    /^(packages|apps|src|core)\//i.test(file)
  );
};

/** Project-relative anchors used to trim Next/webpack stack prefixes. */
const PROJECT_PATH_ANCHORS = [
  'packages/',
  'apps/',
  'core/',
  'src/',
];

/**
 * Turn stack paths into repo-searchable file paths.
 * e.g. `(pages-dir-browser)/../../packages/web/src/.../index.tsx`
 *   → `packages/web/src/.../index.tsx`
 */
export const normalizeStackPath = (file: string): string => {
  let path = file.trim().replace(/\\/g, '/');

  // Drop query string (?v=...)
  const queryIndex = path.indexOf('?');
  if (queryIndex !== -1) {
    path = path.slice(0, queryIndex);
  }

  // Dev-server URL → path (`http://localhost:5177/src/App.tsx` → `/src/App.tsx`)
  path = path.replace(/^(?:https?|file):\/\/[^/]*/i, '');

  const webpackInternal = path.match(/^webpack-internal:\/\/\/?(.*)$/);
  if (webpackInternal?.[1]) {
    path = webpackInternal[1];
  }
  const webpack = path.match(/^webpack:\/\/\/?(?:_N_E\/)?(.*)$/);
  if (webpack?.[1]) {
    path = webpack[1];
  }

  // Next.js / Turbopack layer tags: (pages-dir-browser)/, (app-pages-browser)/, …
  path = path.replace(/^\([^)]+\)\//, '');
  path = path.replace(/^\.\//, '');

  // Prefer slicing from a known monorepo root segment
  const lower = path.toLowerCase();
  for (const anchor of PROJECT_PATH_ANCHORS) {
    const index = lower.indexOf(anchor);
    if (index !== -1) {
      return path.slice(index);
    }
  }

  // Strip leading ../ that only exists for bundler relativity
  while (path.startsWith('../')) {
    path = path.slice(3);
  }
  while (path.startsWith('./')) {
    path = path.slice(2);
  }

  return path;
};

export const parseStackFrameLocation = (
  frame: string,
): DebugSourceLocation | null => {
  const trimmed = frame.trim();
  if (!trimmed) {
    return null;
  }
  const match =
    trimmed.match(FILE_IN_PAREN) ??
    trimmed.match(FILE_AT_PREFIX) ??
    trimmed.match(FILE_FIREFOX);
  if (!match) {
    return null;
  }
  const rawFile = match[1] ?? '';
  // Check before normalizing: anchors may slice away the node_modules/.vite prefix
  if (isRuntimeFramePath(rawFile)) {
    return null;
  }
  const fileName = normalizeStackPath(rawFile);
  const lineNumber = Number(match[2]);
  const columnNumber = Number(match[3]);
  if (!isUsefulSourcePath(fileName) || !Number.isFinite(lineNumber) || lineNumber <= 0) {
    return null;
  }
  return {
    fileName,
    lineNumber,
    columnNumber: Number.isFinite(columnNumber) ? columnNumber : undefined,
  };
};

/** Best location from a multi-line stack string. */
export const parseStackTextLocation = (
  stack: string,
  preferName?: string,
): DebugSourceLocation | null => {
  let text = stack;
  if (text.startsWith('Error: react-stack-top-frame\n')) {
    text = text.slice('Error: react-stack-top-frame\n'.length);
  }
  const bottom = text.indexOf('react_stack_bottom_frame');
  if (bottom !== -1) {
    const lastNl = text.lastIndexOf('\n', bottom);
    if (lastNl !== -1) {
      text = text.slice(0, lastNl);
    }
  }

  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  if (preferName) {
    for (const line of lines) {
      if (line.includes(preferName)) {
        const hit = parseStackFrameLocation(line);
        if (hit) {
          return hit;
        }
      }
    }
  }
  for (const line of lines) {
    const hit = parseStackFrameLocation(line);
    if (hit) {
      return hit;
    }
  }
  return null;
};

export const parseDebugStackError = (error: unknown): DebugSourceLocation | null => {
  if (!error || typeof error !== 'object') {
    return null;
  }
  let stack: string | undefined;
  try {
    const ErrorCtor = Error as ErrorConstructor & {
      prepareStackTrace?: ((error: Error, stackTraces: unknown) => unknown) | undefined;
    };
    const prev = ErrorCtor.prepareStackTrace;
    ErrorCtor.prepareStackTrace = undefined;
    stack = typeof (error as Error).stack === 'string' ? (error as Error).stack : undefined;
    ErrorCtor.prepareStackTrace = prev;
  } catch {
    stack = typeof (error as Error).stack === 'string' ? (error as Error).stack : undefined;
  }
  if (!stack) {
    return null;
  }
  return parseStackTextLocation(stack);
};

type FiberDebug = Fiber & {
  _debugStack?: Error | null;
  type?: unknown;
  elementType?: unknown;
};

const getComponentFn = (
  fiber: FiberDebug,
): { fn: ((...args: never[]) => unknown) & { displayName?: string; name?: string }; name: string } | null => {
  const type = fiber.type ?? fiber.elementType;
  if (typeof type === 'function') {
    const fn = type as ((...args: never[]) => unknown) & {
      displayName?: string;
      name?: string;
    };
    return { fn, name: fn.displayName || fn.name || '' };
  }
  if (type && typeof type === 'object') {
    const render = (type as { render?: unknown; displayName?: string }).render;
    if (typeof render === 'function') {
      const fn = render as ((...args: never[]) => unknown) & {
        displayName?: string;
        name?: string;
      };
      const wrapperName = (type as { displayName?: string }).displayName || '';
      return { fn, name: fn.displayName || fn.name || wrapperName };
    }
  }
  return null;
};

let captureReentry = false;

/**
 * Capture function definition frame (DevTools "source" line).
 * Calling a hook component outside render throws — the thrown stack still
 * points at the component file (same idea as describeNativeComponentFrame).
 */
export const captureComponentFunctionLocation = (
  fiber: FiberDebug,
): DebugSourceLocation | null => {
  const resolved = getComponentFn(fiber);
  if (!resolved || captureReentry) {
    return null;
  }
  const { fn, name } = resolved;
  captureReentry = true;
  try {
    let sample: Error | null = null;
    try {
      const result = (fn as (props?: unknown) => unknown)({});
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        void (result as Promise<unknown>).catch(() => undefined);
      }
    } catch (error) {
      sample = error as Error;
    }
    if (!sample?.stack) {
      return null;
    }
    return parseStackTextLocation(sample.stack, name || undefined);
  } catch {
    return null;
  } finally {
    captureReentry = false;
  }
};

/**
 * Resolve source: legacy `_debugSource` → `_debugStack` → component function frame.
 */
export const resolveFiberSourceLocation = (
  fiber: Fiber | null,
  maxDepth = 28,
): DebugSourceLocation | null => {
  let current: FiberDebug | null = fiber as FiberDebug | null;
  let guard = 0;
  const candidates: FiberDebug[] = [];

  while (current && guard < maxDepth) {
    guard += 1;
    candidates.push(current);

    const legacy = current._debugSource;
    if (legacy?.fileName && legacy.lineNumber != null && legacy.lineNumber > 0) {
      return {
        fileName: legacy.fileName,
        lineNumber: legacy.lineNumber,
        columnNumber: legacy.columnNumber,
      };
    }

    const fromStack = parseDebugStackError(current._debugStack);
    if (fromStack) {
      return fromStack;
    }

    current = current.return as FiberDebug | null;
  }

  for (const candidate of candidates.slice(0, 6)) {
    const fromFn = captureComponentFunctionLocation(candidate);
    if (fromFn) {
      return fromFn;
    }
  }

  return null;
};
