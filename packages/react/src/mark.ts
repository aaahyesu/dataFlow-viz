import {
  createElement,
  forwardRef,
  type ComponentType,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from 'react';

const MARK_ATTR = 'data-dataflow-mark';

export type MarkOptions = {
  name: string;
};

/**
 * Manual marking fallback when Fiber displayName is insufficient.
 * Sets displayName and a data attribute for easier filtering in the overlay.
 */
export const mark = <P extends object>(
  Component: ComponentType<P>,
  options: MarkOptions,
): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> => {
  const Marked = forwardRef<unknown, P>((props, ref) => {
    return createElement(Component, { ...props, ref, [MARK_ATTR]: options.name } as P);
  });
  Marked.displayName = `DataflowViz.mark(${options.name})`;
  return Marked;
};

export const DATAFLOW_MARK_ATTR = MARK_ATTR;
