import { summarizeProp, type PropKind, type PropSummary } from '@dataflow-viz/core';

import type { Fiber } from './types';
import { getDisplayName, shouldIncludeFiber } from './find-roots';
import { registerFiber } from './fiber-registry';
import { getFiberId } from './snapshot';

const NOISE_NAME =
  /^(Anonymous|Provider|Consumer|Context\.Provider|Context\.Consumer|ForwardRef|Memo\(|Fragment|Suspense|ErrorBoundary|HydrationBoundary|QueryClientProvider|ConfigProvider|ThemeProvider|AppProvider|AuthProvider|AntdThemeProvider|AppInsights|IntlProvider|StyleRegistry|PathnameContext|HeadManager|Router|SideEffect)/i;

const WRAPPER_NAME =
  /(Wrapper|Styled|Container|Layout|Box|Flex|Stack|Spacer|Divider|Section|Row|Col|Grid|Frame|Shell|Chrome|Slot|Portal|Overlay|Backdrop|Motion|Animate|Transition)$/i;

const STYLE_PROP_KEYS = new Set([
  'as',
  'forwardedAs',
  'className',
  'style',
  'css',
  'sx',
  'theme',
  'mb',
  'mt',
  'ml',
  'mr',
  'mx',
  'my',
  'm',
  'pb',
  'pt',
  'pl',
  'pr',
  'px',
  'py',
  'p',
  'gap',
  'rowGap',
  'columnGap',
  'flex',
  'flexDirection',
  'flexWrap',
  'alignItems',
  'justifyContent',
  'itemsCenter',
  'justify',
  'align',
  'width',
  'height',
  'minWidth',
  'minHeight',
  'maxWidth',
  'maxHeight',
  'display',
  'position',
  'top',
  'left',
  'right',
  'bottom',
  'color',
  'bg',
  'background',
  'backgroundColor',
  'border',
  'radius',
  'borderRadius',
  'shadow',
  'opacity',
  'zIndex',
  'overflow',
  'text',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'textAlign',
  'whiteSpace',
  'cursor',
  'variant',
  'size',
  'fullWidth',
  'fullHeight',
  'center',
  'bold',
  'italic',
  'underline',
  'children',
]);

/**
 * Resolve the React Fiber attached to a DOM node (unofficial API).
 * React often stores the key as a non-enumerable property — use getOwnPropertyNames.
 */
export const getFiberFromNode = (node: Element | null): Fiber | null => {
  if (!node) {
    return null;
  }
  const record = node as Element & Record<string, unknown>;
  const keys = Object.getOwnPropertyNames(record);
  for (const key of keys) {
    if (key.startsWith('__reactFiber') || key.startsWith('__reactInternalInstance')) {
      return record[key] as Fiber;
    }
  }
  for (const key in record) {
    if (key.startsWith('__reactFiber') || key.startsWith('__reactInternalInstance')) {
      return record[key] as Fiber;
    }
  }
  return null;
};

const isNoiseName = (name: string) =>
  NOISE_NAME.test(name) ||
  name.startsWith('DataflowViz') ||
  name.startsWith('DataflowOverlay') ||
  name.toLowerCase().includes('dataflow');

const propKeys = (fiber: Fiber): string[] => {
  const props = fiber.memoizedProps;
  if (!props || typeof props !== 'object') {
    return [];
  }
  return Object.keys(props).filter((key) => key !== 'children');
};

const isMostlyStyleProps = (fiber: Fiber): boolean => {
  const keys = propKeys(fiber);
  if (keys.length === 0) {
    return true;
  }
  const styleish = keys.filter((key) => STYLE_PROP_KEYS.has(key) || /^(m|p|gap|flex|align|justify|bg|text)/i.test(key));
  return styleish.length / keys.length >= 0.7;
};

export const isLayoutWrapperFiber = (fiber: Fiber): boolean => {
  const name = getDisplayName(fiber);
  if (WRAPPER_NAME.test(name)) {
    return true;
  }
  if (isMostlyStyleProps(fiber) && propKeys(fiber).length <= 6) {
    return true;
  }
  return false;
};

/** Higher = more likely the component the user cares about */
export const scoreInspectFiber = (fiber: Fiber): number => {
  const name = getDisplayName(fiber);
  let score = 10;
  const keys = propKeys(fiber);

  if (isNoiseName(name)) {
    score -= 100;
  }
  if (isLayoutWrapperFiber(fiber)) {
    score -= 40;
  }
  if (WRAPPER_NAME.test(name)) {
    score -= 25;
  }
  if (isMostlyStyleProps(fiber)) {
    score -= 20;
  }

  // Data-ish props
  for (const key of keys) {
    if (/^(states|events|data|item|items|product|hotel|package|schedule|detail|value|info|model|entity)/i.test(key)) {
      score += 25;
    }
    if (STYLE_PROP_KEYS.has(key)) {
      score -= 2;
    }
  }

  if (keys.length >= 4 && !isMostlyStyleProps(fiber)) {
    score += 15;
  }
  if (fiber._debugSource?.fileName) {
    const file = fiber._debugSource.fileName.replace(/\\/g, '/');
    if (/(features|entities|widgets|pages|presentation|components\/(?!common\/ui))/i.test(file)) {
      score += 10;
    }
    if (/(ui\/|styled|wrapper)/i.test(file)) {
      score -= 8;
    }
  }
  if (fiber._debugHookTypes && fiber._debugHookTypes.length > 0) {
    score += 8;
  }

  return score;
};

export type InspectCandidate = {
  fiberId: string;
  name: string;
  fiber: Fiber;
  score: number;
  isWrapper: boolean;
  propKeys: string[];
  fileName?: string;
};

/**
 * Collect composite fibers from the clicked host up toward the root.
 */
export const collectInspectCandidates = (start: Fiber | null): InspectCandidate[] => {
  const list: InspectCandidate[] = [];
  const seen = new Set<string>();
  let current = start;
  let guard = 0;

  while (current && guard < 80) {
    guard += 1;
    if (current.tag !== 3 && shouldIncludeFiber(current)) {
      const name = getDisplayName(current);
      if (!isNoiseName(name)) {
        const id = getFiberId(current);
        if (!seen.has(id)) {
          seen.add(id);
          list.push({
            fiberId: id,
            name,
            fiber: current,
            score: scoreInspectFiber(current),
            isWrapper: isLayoutWrapperFiber(current),
            propKeys: propKeys(current),
            fileName: current._debugSource?.fileName,
          });
        }
      }
    }
    current = current.return;
  }

  return list;
};

export const pickBestCandidate = (candidates: InspectCandidate[]): InspectCandidate | null => {
  if (candidates.length === 0) {
    return null;
  }
  // Prefer non-wrappers among the nearest ~8 ancestors
  const near = candidates.slice(0, 8);
  const ranked = [...near].sort((a, b) => b.score - a.score);
  const best = ranked[0];
  // If best is still a weak wrapper and a better parent exists nearby, prefer parent
  if (best.isWrapper || best.score < 5) {
    const better = ranked.find((item) => !item.isWrapper && item.score >= 15);
    if (better) {
      return better;
    }
  }
  return best;
};

/**
 * Nearest useful composite fiber above a host fiber.
 */
export const findInspectableFiber = (
  start: Fiber | null,
  options?: { allowNoise?: boolean },
): Fiber | null => {
  const candidates = collectInspectCandidates(start);
  if (candidates.length === 0 && options?.allowNoise) {
    let current = start;
    let guard = 0;
    while (current && guard < 40) {
      guard += 1;
      if (current.tag !== 3 && shouldIncludeFiber(current)) {
        return current;
      }
      current = current.return;
    }
  }
  return pickBestCandidate(candidates)?.fiber ?? null;
};

export type InspectResult = {
  fiberId: string;
  name: string;
  fiber: Fiber;
  candidates: InspectCandidate[];
};

export const inspectDomNode = (node: Element | null): InspectResult | null => {
  let current: Element | null = node;
  let guard = 0;

  while (current && guard < 50) {
    guard += 1;
    if (current.closest?.('[data-dataflow-overlay], [data-dataflow-picker]')) {
      return null;
    }

    if (
      current.id === '__next' ||
      current.id === 'root' ||
      current.id === 'app' ||
      current === document.body ||
      current === document.documentElement
    ) {
      break;
    }

    const hostFiber = getFiberFromNode(current);
    if (hostFiber) {
      const candidates = collectInspectCandidates(hostFiber);
      const best = pickBestCandidate(candidates);
      if (best) {
        return {
          fiberId: best.fiberId,
          name: best.name,
          fiber: best.fiber,
          candidates,
        };
      }
    }
    current = current.parentElement;
  }
  return null;
};

/** Find a DOM rect for highlighting — prefer host descendant of the fiber. */
export const getFiberHighlightRect = (fiber: Fiber): DOMRect | null => {
  let current: Fiber | null = fiber;
  let guard = 0;
  while (current && guard < 40) {
    guard += 1;
    if (current.tag === 5 && current.stateNode instanceof Element) {
      return current.stateNode.getBoundingClientRect();
    }
    current = current.child;
  }

  const queue: Fiber[] = fiber.child ? [fiber.child] : [];
  while (queue.length > 0 && guard < 200) {
    guard += 1;
    const item = queue.shift()!;
    if (item.tag === 5 && item.stateNode instanceof Element) {
      return item.stateNode.getBoundingClientRect();
    }
    if (item.child) {
      queue.push(item.child);
    }
    if (item.sibling) {
      queue.push(item.sibling);
    }
  }
  return null;
};

const buildPropsSummary = (
  props: Record<string, unknown> | null,
): Record<string, PropSummary> => {
  if (!props) {
    return {};
  }
  const summary: Record<string, PropSummary> = {};
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children') {
      continue;
    }
    summary[key] = summarizeProp(value, key);
  }
  return summary;
};

export type MaterializedFiberTree = {
  components: Array<{
    id: string;
    name: string;
    propsSummary: Record<string, PropSummary>;
    fileName?: string;
    hookTypes?: string[];
    depth: number;
  }>;
  renders: Array<{ from: string; to: string }>;
  props: Array<{ from: string; to: string; path: string; kind: PropKind }>;
};

/**
 * Build a small graph around a picked fiber (ancestors + self + shallow children)
 * so the selection exists even when the periodic full snapshot was truncated.
 */
export const materializeFiberFocus = (picked: Fiber): MaterializedFiberTree => {
  const components: MaterializedFiberTree['components'] = [];
  const renders: MaterializedFiberTree['renders'] = [];
  const props: MaterializedFiberTree['props'] = [];
  const seen = new Set<string>();

  const pushComponent = (fiber: Fiber, depth: number) => {
    if (!shouldIncludeFiber(fiber) || fiber.tag === 3) {
      return null;
    }
    const id = getFiberId(fiber);
    registerFiber(id, fiber);
    if (seen.has(id)) {
      return id;
    }
    seen.add(id);
    components.push({
      id,
      name: getDisplayName(fiber),
      propsSummary: buildPropsSummary(fiber.memoizedProps),
      fileName: fiber._debugSource?.fileName,
      hookTypes: fiber._debugHookTypes ?? undefined,
      depth,
    });
    return id;
  };

  const chain: Fiber[] = [];
  let cursor: Fiber | null = picked;
  let guard = 0;
  while (cursor && guard < 60) {
    guard += 1;
    if (shouldIncludeFiber(cursor) && cursor.tag !== 3) {
      chain.unshift(cursor);
    }
    cursor = cursor.return;
  }

  let parentId: string | null = null;
  chain.forEach((fiber, depth) => {
    const id = pushComponent(fiber, depth);
    if (id && parentId) {
      renders.push({ from: parentId, to: id });
      const parentFiber = chain[depth - 1];
      if (parentFiber?.memoizedProps && fiber.memoizedProps) {
        for (const [key, value] of Object.entries(fiber.memoizedProps)) {
          if (key === 'children' || value === null || value === undefined) {
            continue;
          }
          if (parentFiber.memoizedProps[key] === value) {
            const summary = summarizeProp(value, key);
            props.push({ from: parentId, to: id, path: key, kind: summary.kind });
          }
        }
      }
    }
    if (id) {
      parentId = id;
    }
  });

  const pickedId = getFiberId(picked);
  const walkChild = (fiber: Fiber | null, parent: string, depth: number) => {
    if (!fiber || depth > 2 || seen.size > 80) {
      return;
    }
    if (shouldIncludeFiber(fiber) && fiber.tag !== 3) {
      const id = pushComponent(fiber, depth);
      if (id) {
        renders.push({ from: parent, to: id });
        walkChild(fiber.child, id, depth + 1);
      } else {
        walkChild(fiber.child, parent, depth);
      }
    } else {
      walkChild(fiber.child, parent, depth);
    }
    walkChild(fiber.sibling, parent, depth);
  };
  walkChild(picked.child, pickedId, chain.length || 1);

  return { components, renders, props };
};
