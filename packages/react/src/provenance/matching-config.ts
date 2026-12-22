/**
 * Host-specific matching hints.
 *
 * The library ships only generic layout vocabulary (nav / menu / header / footer / …).
 * Apps whose layout or site-config data uses their own field or component names
 * (e.g. a server-rendered global nav bag with numeric site / menu ids) pass them here
 * via `<DataflowVizProvider matching={…}>`, so those names never live in this repo.
 */
export type MatchingOptions = {
  /**
   * Extra patterns for layout / site-config data paths. Tested against the full
   * path (`layout.navItems[5].siteId`) and each segment (`siteId`). Matching paths
   * never become the source of rich product text.
   */
  layoutFieldPatterns?: RegExp[];
  /** Extra patterns for layout shell component names (never pick owners or graph foci). */
  layoutComponentPatterns?: RegExp[];
};

type ResolvedMatchingOptions = Required<MatchingOptions>;

const EMPTY: ResolvedMatchingOptions = { layoutFieldPatterns: [], layoutComponentPatterns: [] };

let current: ResolvedMatchingOptions = EMPTY;

/** Called by `DataflowVizProvider`; last mounted Provider wins. */
export const configureMatching = (options?: MatchingOptions): void => {
  current = {
    layoutFieldPatterns: options?.layoutFieldPatterns ?? [],
    layoutComponentPatterns: options?.layoutComponentPatterns ?? [],
  };
};

export const resetMatching = (): void => {
  current = EMPTY;
};

const test = (pattern: RegExp, value: string): boolean => {
  // Global / sticky regexes keep lastIndex between calls; reset so results are stable.
  pattern.lastIndex = 0;
  return pattern.test(value);
};

export const matchesLayoutFieldOption = (path: string): boolean => {
  const patterns = current.layoutFieldPatterns;
  if (!patterns.length || !path) {
    return false;
  }
  const segments = path.split('.').map((segment) => segment.replace(/\[\d+\]/g, ''));
  return patterns.some((pattern) => test(pattern, path) || segments.some((segment) => test(pattern, segment)));
};

export const matchesLayoutComponentOption = (name: string): boolean =>
  !!name && current.layoutComponentPatterns.some((pattern) => test(pattern, name));
