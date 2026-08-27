import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import type {
  ComponentNode,
  GraphSnapshot,
  GraphStore,
  SourceNode,
} from '@dataflow-viz/core';

import { useGraphSnapshot } from '../hooks/use-graph-snapshot';
import { FlowPanel } from '../flow/FlowPanel';
import { ValueInspectPanel } from '../inspect/ValueInspectPanel';
import type { DomPickTarget } from '../inspect/dom-value';
import { materializeFiberFocus } from '../fiber/from-dom';
import { registerFiber } from '../fiber/fiber-registry';
import type { DomPickPayload } from './ElementPicker';
import { useDataflowViz } from '../provider/DataflowVizProvider';
import { ElementPicker } from './ElementPicker';

export type DataflowOverlayProps = {
  store: GraphStore;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

type InspectSession = {
  dom: DomPickTarget;
  fiberId: string;
  /** Snapshot of memoizedProps at pick time — survives registry clear */
  props: Record<string, unknown>;
};

type ViewMode = 'inspect' | 'tree' | 'sources' | 'search';
type PanelSize = 'dock' | 'wide' | 'full';

const NOISE_NAME =
  /^(Anonymous|Provider|Consumer|Context|ForwardRef|Memo|Fragment|Suspense|ErrorBoundary|HydrationBoundary|QueryClientProvider|ConfigProvider|ThemeProvider|AppProvider|AuthProvider)/i;

const fabStyle: CSSProperties = {
  position: 'fixed',
  right: 16,
  bottom: 16,
  zIndex: 2147483646,
  border: '1px solid #3f4450',
  borderRadius: 8,
  background: '#1c1f26',
  color: '#e8eaed',
  padding: '10px 14px',
  cursor: 'pointer',
  fontFamily: 'ui-sans-serif, system-ui, sans-serif',
  fontSize: 13,
  fontWeight: 600,
  letterSpacing: '0.01em',
};

const btn: CSSProperties = {
  border: '1px solid #3f4450',
  borderRadius: 6,
  background: '#252a33',
  color: '#e8eaed',
  cursor: 'pointer',
  padding: '4px 8px',
  fontSize: 12,
  fontFamily: 'ui-sans-serif, system-ui, sans-serif',
};

const btnActive: CSSProperties = {
  ...btn,
  background: '#3a516b',
  borderColor: '#5b7ea3',
};

type TreeIndex = {
  byId: Map<string, ComponentNode>;
  children: Map<string, string[]>;
  parent: Map<string, string>;
  roots: ComponentNode[];
  nameById: Map<string, string>;
};

const buildTree = (snapshot: GraphSnapshot): TreeIndex => {
  const components = snapshot.nodes.filter(
    (node): node is ComponentNode => node.type === 'component',
  );
  const byId = new Map(components.map((node) => [node.id, node]));
  const children = new Map<string, string[]>();
  const parent = new Map<string, string>();
  const nameById = new Map<string, string>();

  for (const node of snapshot.nodes) {
    if (node.type === 'component' || node.type === 'context') {
      nameById.set(node.id, node.name);
    } else {
      nameById.set(node.id, node.label);
    }
  }

  for (const edge of snapshot.edges) {
    if (edge.type !== 'renders') {
      continue;
    }
    if (!byId.has(edge.from) || !byId.has(edge.to)) {
      continue;
    }
    const list = children.get(edge.from) ?? [];
    list.push(edge.to);
    children.set(edge.from, list);
    parent.set(edge.to, edge.from);
  }

  const roots = components.filter((node) => !parent.has(node.id));
  return { byId, children, parent, roots, nameById };
};

const getPath = (id: string, parent: Map<string, string>, nameById: Map<string, string>) => {
  const parts: Array<{ id: string; name: string }> = [];
  let current: string | undefined = id;
  const guard = new Set<string>();
  while (current && !guard.has(current)) {
    guard.add(current);
    parts.unshift({ id: current, name: nameById.get(current) ?? current });
    current = parent.get(current);
  }
  return parts;
};

const countDescendants = (
  id: string,
  children: Map<string, string[]>,
  cache: Map<string, number>,
): number => {
  const hit = cache.get(id);
  if (hit !== undefined) {
    return hit;
  }
  let total = 0;
  for (const childId of children.get(id) ?? []) {
    total += 1 + countDescendants(childId, children, cache);
  }
  cache.set(id, total);
  return total;
};

const shortFile = (fileName?: string) => {
  if (!fileName) {
    return '';
  }
  const parts = fileName.replace(/\\/g, '/').split('/');
  return parts.slice(-2).join('/');
};

const Muted = ({ children }: { children: ReactNode }) => (
  <div style={{ opacity: 0.45, fontSize: 12 }}>{children}</div>
);

const Breadcrumb = ({
  path,
  onSelect,
}: {
  path: Array<{ id: string; name: string }>;
  onSelect: (id: string) => void;
}) => {
  if (path.length === 0) {
    return null;
  }
  const shown =
    path.length > 6
      ? [...path.slice(0, 2), { id: '__ellipsis', name: '…' }, ...path.slice(-3)]
      : path;
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: 4,
        alignItems: 'center',
        padding: '8px 12px',
        borderBottom: '1px solid #2f333c',
        fontSize: 12,
        background: '#171a20',
      }}
    >
      {shown.map((part, index) => (
        <span key={`${part.id}-${index}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {index > 0 && <span style={{ opacity: 0.35 }}>/</span>}
          {part.id === '__ellipsis' ? (
            <span style={{ opacity: 0.45 }}>…</span>
          ) : (
            <button
              type="button"
              onClick={() => onSelect(part.id)}
              style={{
                border: 'none',
                background: 'transparent',
                color: index === shown.length - 1 ? '#e8eaed' : '#8b93a7',
                cursor: 'pointer',
                padding: 0,
                fontWeight: index === shown.length - 1 ? 650 : 400,
              }}
            >
              {part.name}
            </button>
          )}
        </span>
      ))}
    </div>
  );
};

export const DataflowOverlay = ({
  store,
  open: openProp,
  onOpenChange,
}: DataflowOverlayProps) => {
  const snapshot = useGraphSnapshot(store);
  const dataflow = useDataflowViz();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const setOpen = (next: boolean) => {
    onOpenChange?.(next);
    if (openProp === undefined) {
      setInternalOpen(next);
    }
  };

  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useState<ViewMode>('inspect');
  const [panelSize, setPanelSize] = useState<PanelSize>('wide');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectPick, setInspectPick] = useState<InspectSession | null>(null);
  const [focusRootId, setFocusRootId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [hideNoise, setHideNoise] = useState(true);
  const [picking, setPicking] = useState(false);

  const tree = useMemo(() => buildTree(snapshot), [snapshot]);
  const descendantCache = useMemo(() => new Map<string, number>(), [snapshot]);

  const selectedPath = useMemo(() => {
    if (!selectedId || !tree.byId.has(selectedId)) {
      return [] as Array<{ id: string; name: string }>;
    }
    return getPath(selectedId, tree.parent, tree.nameById);
  }, [selectedId, tree]);

  const searchHits = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return [] as ComponentNode[];
    }
    return Array.from(tree.byId.values())
      .filter((node) => {
        if (hideNoise && NOISE_NAME.test(node.name)) {
          return false;
        }
        return (
          node.name.toLowerCase().includes(q) ||
          node.id.toLowerCase().includes(q) ||
          (node.fileName?.toLowerCase().includes(q) ?? false)
        );
      })
      .slice(0, 80);
  }, [query, tree, hideNoise]);

  const sources = useMemo(
    () => snapshot.nodes.filter((node): node is SourceNode => node.type === 'source'),
    [snapshot.nodes],
  );

  const visibleRoots = useMemo(() => {
    if (focusRootId && tree.byId.has(focusRootId)) {
      return [tree.byId.get(focusRootId)!];
    }
    return tree.roots;
  }, [focusRootId, tree]);

  const ensureExpandedTo = useCallback(
    (id: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        let current: string | undefined = id;
        const guard = new Set<string>();
        while (current && !guard.has(current)) {
          guard.add(current);
          const parentId = tree.parent.get(current);
          if (parentId) {
            next.add(parentId);
          }
          current = parentId;
        }
        return next;
      });
    },
    [tree.parent],
  );

  const selectNode = useCallback(
    (id: string) => {
      setSelectedId(id);
      ensureExpandedTo(id);
      if (query.trim()) {
        setViewMode('tree');
      }
    },
    [ensureExpandedTo, query],
  );

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const expandToDepth = (depth: number) => {
    const next = new Set<string>();
    const walk = (id: string, currentDepth: number) => {
      if (currentDepth >= depth) {
        return;
      }
      next.add(id);
      for (const childId of tree.children.get(id) ?? []) {
        walk(childId, currentDepth + 1);
      }
    };
    for (const root of visibleRoots) {
      walk(root.id, 0);
    }
    setExpanded(next);
  };

  const collapseAll = () => {
    setExpanded(new Set());
  };

  const startPick = useCallback(() => {
    setPicking(true);
    setOpen(true);
  }, []);

  const handlePick = useCallback(
    (payload: DomPickPayload) => {
      setPicking(false);
      setOpen(true);
      setPanelSize('wide');
      registerFiber(payload.fiberId, payload.fiber);
      dataflow.pinFiber(payload.fiber);
      store.mergeRuntimeFocus(materializeFiberFocus(payload.fiber));
      selectNode(payload.fiberId);
      setFocusRootId(payload.fiberId);
      setInspectPick({
        dom: payload.domTarget,
        fiberId: payload.fiberId,
        props: { ...(payload.fiber.memoizedProps ?? {}) },
      });
      setViewMode('inspect');
    },
    [selectNode, store, dataflow],
  );

  const cancelPick = useCallback(() => {
    setPicking(false);
  }, []);

  const seededRef = useRef(false);

  const visibleRootKey = visibleRoots.map((node) => node.id).join('|');

  useEffect(() => {
    seededRef.current = false;
  }, [focusRootId]);

  useEffect(() => {
    if (!visibleRootKey || seededRef.current) {
      return;
    }
    seededRef.current = true;
    const next = new Set<string>();
    const walk = (id: string, currentDepth: number) => {
      if (currentDepth >= 1) {
        return;
      }
      next.add(id);
      for (const childId of tree.children.get(id) ?? []) {
        walk(childId, currentDepth + 1);
      }
    };
    for (const root of visibleRoots) {
      walk(root.id, 0);
    }
    setExpanded(next);
  }, [visibleRootKey, visibleRoots, tree.children]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === '`' && event.ctrlKey) {
        event.preventDefault();
        setOpen(!open);
      }
      if (!open) {
        return;
      }
      if (event.key === 'Escape') {
        if (picking) {
          setPicking(false);
        } else if (focusRootId) {
          setFocusRootId(null);
        } else {
          setOpen(false);
        }
      }
      if (event.key === 'c' && event.altKey) {
        event.preventDefault();
        startPick();
      }
      if (event.key === 'f' && event.altKey) {
        event.preventDefault();
        setPanelSize((prev) => (prev === 'full' ? 'wide' : 'full'));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, focusRootId, picking, startPick]);

  if (!open) {
    return (
      <div style={{ position: 'fixed', right: 16, bottom: 16, zIndex: 2147483646, display: 'flex', gap: 8 }}>
        <button type="button" style={fabStyle} onClick={startPick} title="Pick element (Alt+C)">
          ⌖ 요소 pick
        </button>
        <button type="button" style={fabStyle} onClick={() => setOpen(true)}>
          dataflow-viz
        </button>
      </div>
    );
  }

  if (picking) {
    return (
      <>
        <ElementPicker active onPick={handlePick} onCancel={cancelPick} />
        <div
          data-dataflow-overlay="true"
          style={{
            position: 'fixed',
            right: 16,
            bottom: 16,
            zIndex: 2147483646,
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            background: '#1c1f26',
            border: '1px solid #3f4450',
            borderRadius: 10,
            padding: '8px 10px',
            fontFamily: 'ui-sans-serif, system-ui, sans-serif',
            color: '#e8eaed',
            fontSize: 12,
          }}
        >
          <span style={{ opacity: 0.8 }}>Pick mode</span>
          <button type="button" style={btn} onClick={cancelPick}>
            cancel
          </button>
        </div>
      </>
    );
  }

  const componentCount = tree.byId.size;
  const sourceCount = sources.length;

  const panelStyle: CSSProperties =
    panelSize === 'full'
      ? {
          position: 'fixed',
          inset: 12,
          zIndex: 2147483646,
          display: 'flex',
          flexDirection: 'column',
          fontFamily: 'ui-sans-serif, system-ui, sans-serif',
          color: '#e8eaed',
          background: '#12151a',
          border: '1px solid #343a46',
          borderRadius: 12,
          overflow: 'hidden',
          boxShadow: '0 16px 48px rgba(0,0,0,0.5)',
        }
      : {
          position: 'fixed',
          right: 12,
          bottom: 12,
          width: panelSize === 'wide' ? 'min(920px, calc(100vw - 24px))' : 440,
          height: panelSize === 'wide' ? 'min(78vh, 820px)' : 'min(62vh, 560px)',
          zIndex: 2147483646,
          display: 'flex',
          flexDirection: 'column',
          fontFamily: 'ui-sans-serif, system-ui, sans-serif',
          color: '#e8eaed',
          background: '#12151a',
          border: '1px solid #343a46',
          borderRadius: 12,
          overflow: 'hidden',
          boxShadow: '0 16px 48px rgba(0,0,0,0.5)',
        };

  const renderTreeNode = (id: string, depth: number): ReactNode => {
    const node = tree.byId.get(id);
    if (!node) {
      return null;
    }
    const childIds = tree.children.get(id) ?? [];
    const noisy = NOISE_NAME.test(node.name);
    if (hideNoise && noisy && depth > 0) {
      return childIds.map((childId) => renderTreeNode(childId, depth));
    }

    const isExpanded = expanded.has(id);
    const hasChildren = childIds.length > 0;
    const descendantCount = hasChildren
      ? countDescendants(id, tree.children, descendantCache)
      : 0;
    const isSelected = selectedId === id;
    const readsCount = snapshot.edges.filter(
      (edge) => edge.type === 'reads' && edge.from === id,
    ).length;
    const propsCount = Object.keys(node.propsSummary).length;

    return (
      <div key={id}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            paddingLeft: 8 + depth * 14,
            paddingRight: 8,
            background: isSelected ? '#243246' : 'transparent',
            borderLeft: isSelected ? '2px solid #5b9fd4' : '2px solid transparent',
          }}
        >
          <button
            type="button"
            onClick={() => (hasChildren ? toggleExpand(id) : selectNode(id))}
            style={{
              width: 18,
              height: 22,
              border: 'none',
              background: 'transparent',
              color: hasChildren ? '#9aa3b5' : 'transparent',
              cursor: hasChildren ? 'pointer' : 'default',
              padding: 0,
              fontSize: 11,
            }}
            aria-label={isExpanded ? 'collapse' : 'expand'}
          >
            {hasChildren ? (isExpanded ? '▾' : '▸') : '·'}
          </button>
          <button
            type="button"
            onClick={() => selectNode(id)}
            onDoubleClick={() => setFocusRootId(id)}
            style={{
              flex: 1,
              minWidth: 0,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              border: 'none',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              textAlign: 'left',
              padding: '5px 4px',
              fontSize: 13,
            }}
          >
            <span
              style={{
                color: noisy ? '#8b93a7' : '#7ee0c5',
                fontWeight: isSelected ? 650 : 500,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={node.name}
            >
              {node.name}
            </span>
            <span style={{ opacity: 0.4, fontSize: 11, flexShrink: 0 }}>
              {hasChildren ? `${childIds.length}` : ''}
              {descendantCount > childIds.length ? `/${descendantCount}` : ''}
            </span>
            {readsCount > 0 && (
              <span style={{ color: '#e6c07b', fontSize: 11, flexShrink: 0 }}>api {readsCount}</span>
            )}
            {propsCount > 0 && depth < 8 && (
              <span style={{ opacity: 0.35, fontSize: 11, flexShrink: 0 }}>p{propsCount}</span>
            )}
          </button>
        </div>
        {isExpanded && hasChildren && childIds.map((childId) => renderTreeNode(childId, depth + 1))}
      </div>
    );
  };

  return (
    <div style={panelStyle} data-dataflow-overlay="true">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '10px 12px',
          borderBottom: '1px solid #2f333c',
          background: '#181b22',
        }}
      >
        <strong style={{ fontSize: 14 }}>dataflow-viz</strong>
        <span style={{ opacity: 0.55, fontSize: 12 }}>
          {componentCount} components · {sourceCount} sources
        </span>
        <div style={{ flex: 1 }} />
        <button type="button" style={btnActive} onClick={startPick} title="Alt+C">
          ⌖ 요소 pick
        </button>
        {(['dock', 'wide', 'full'] as PanelSize[]).map((size) => (
          <button
            key={size}
            type="button"
            style={panelSize === size ? btnActive : btn}
            onClick={() => setPanelSize(size)}
          >
            {size}
          </button>
        ))}
        <button type="button" style={btn} onClick={() => setOpen(false)}>
          close
        </button>
      </div>

      <div
        style={{
          display: 'flex',
          gap: 8,
          padding: '8px 12px',
          borderBottom: '1px solid #2f333c',
          alignItems: 'center',
          flexWrap: 'wrap',
        }}
      >
        <input
          value={query}
          onChange={(event) => {
            const value = event.target.value;
            setQuery(value);
            if (value.trim()) {
              setViewMode('search');
            }
          }}
          placeholder="Search component / file…"
          style={{
            flex: '1 1 220px',
            minWidth: 180,
            background: '#0e1014',
            border: '1px solid #3f4450',
            color: '#e8eaed',
            borderRadius: 6,
            padding: '8px 10px',
            fontSize: 13,
          }}
        />
        {(['inspect', 'tree', 'sources', 'search'] as ViewMode[]).map((mode) => (
          <button
            key={mode}
            type="button"
            style={viewMode === mode ? btnActive : btn}
            onClick={() => setViewMode(mode)}
          >
            {mode === 'inspect' ? '출처' : mode}
          </button>
        ))}
        <button
          type="button"
          style={hideNoise ? btnActive : btn}
          onClick={() => setHideNoise((value) => !value)}
          title="Hide Provider/Anonymous wrappers"
        >
          hide noise
        </button>
        <button type="button" style={btn} onClick={() => expandToDepth(1)}>
          depth 1
        </button>
        <button type="button" style={btn} onClick={() => expandToDepth(2)}>
          depth 2
        </button>
        <button type="button" style={btn} onClick={() => expandToDepth(3)}>
          depth 3
        </button>
        <button type="button" style={btn} onClick={collapseAll}>
          collapse
        </button>
        {focusRootId && (
          <button type="button" style={btnActive} onClick={() => setFocusRootId(null)}>
            clear focus
          </button>
        )}
      </div>

      <Breadcrumb
        path={
          focusRootId
            ? getPath(focusRootId, tree.parent, tree.nameById)
            : selectedPath
        }
        onSelect={(id) => {
          selectNode(id);
          if (focusRootId) {
            setFocusRootId(id);
          }
        }}
      />

      <div style={{ display: 'flex', minHeight: 0, flex: 1 }}>
        <div
          style={{
            width: panelSize === 'dock' ? '100%' : 320,
            maxWidth: panelSize === 'dock' ? undefined : 360,
            flexShrink: 0,
            overflow: 'auto',
            borderRight: panelSize === 'dock' ? 'none' : '1px solid #2f333c',
            background: '#14171d',
            display: panelSize === 'dock' ? 'none' : 'block',
          }}
        >
          <div
            style={{
              padding: '8px 10px',
              fontSize: 11,
              opacity: 0.5,
              borderBottom: '1px solid #2f333c',
            }}
          >
            Navigator · ⌖ pick으로 요소 클릭 → 출처 탭에서 API/store 확인
          </div>
          {viewMode === 'tree' && (
            <div style={{ padding: '6px 0 16px' }}>
              {visibleRoots.length === 0 && (
                <div style={{ opacity: 0.5, padding: 16 }}>Waiting for fiber snapshot…</div>
              )}
              {visibleRoots.map((root) => renderTreeNode(root.id, 0))}
            </div>
          )}

          {viewMode === 'sources' && (
            <div style={{ padding: 8 }}>
              {sources.length === 0 && <Muted>No sources yet</Muted>}
              {sources.map((source) => (
                <button
                  key={source.id}
                  type="button"
                  onClick={() => setSelectedId(source.id)}
                  style={{
                    display: 'block',
                    width: '100%',
                    textAlign: 'left',
                    border: 'none',
                    borderRadius: 6,
                    background: selectedId === source.id ? '#243246' : 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                    padding: '8px 10px',
                    marginBottom: 2,
                  }}
                >
                  <div style={{ color: '#e6c07b', fontWeight: 600, fontSize: 13 }}>
                    [{source.kind}] {source.status ?? ''}
                  </div>
                  <div
                    style={{
                      opacity: 0.8,
                      fontSize: 12,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={source.label}
                  >
                    {source.label}
                  </div>
                </button>
              ))}
            </div>
          )}

          {viewMode === 'search' && (
            <div style={{ padding: 8 }}>
              {!query.trim() && <Muted>Type a component or file name</Muted>}
              {query.trim() && searchHits.length === 0 && <Muted>No matches</Muted>}
              {searchHits.map((node) => {
                const path = getPath(node.id, tree.parent, tree.nameById)
                  .map((part) => part.name)
                  .join(' / ');
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => {
                      selectNode(node.id);
                      setViewMode('tree');
                    }}
                    onDoubleClick={() => {
                      setFocusRootId(node.id);
                      selectNode(node.id);
                      setViewMode('tree');
                    }}
                    style={{
                      display: 'block',
                      width: '100%',
                      textAlign: 'left',
                      border: 'none',
                      borderRadius: 6,
                      background: selectedId === node.id ? '#243246' : 'transparent',
                      color: 'inherit',
                      cursor: 'pointer',
                      padding: '8px 10px',
                      marginBottom: 2,
                    }}
                  >
                    <div style={{ color: '#7ee0c5', fontWeight: 600 }}>{node.name}</div>
                    <div
                      style={{
                        opacity: 0.45,
                        fontSize: 11,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={path}
                    >
                      {path}
                    </div>
                    {node.fileName && (
                      <div style={{ opacity: 0.35, fontSize: 11 }}>{shortFile(node.fileName)}</div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div
          style={{
            flex: 1,
            overflow: 'auto',
            background: '#0f1217',
            padding: panelSize === 'dock' ? 12 : 16,
            minWidth: 0,
          }}
        >
          {panelSize === 'dock' && (
            <div style={{ marginBottom: 12 }}>
              <Muted>dock 모드에서는 navigator가 숨겨집니다. wide/full로 바꾸세요.</Muted>
            </div>
          )}
          {viewMode === 'inspect' && !inspectPick && (
            <div style={{ padding: 24, lineHeight: 1.6, opacity: 0.8, maxWidth: 420 }}>
              <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 8 }}>요소를 클릭하세요</div>
              <div style={{ fontSize: 13 }}>
                ⌖ pick → 화면의 텍스트·가격·일정 등 <b>보고 싶은 요소</b>를 클릭하면, 그 값이
                어느 컴포넌트·API/store에서 왔는지 바로 표시됩니다.
              </div>
            </div>
          )}
          {viewMode === 'inspect' && inspectPick && selectedId && (
            <ValueInspectPanel
              pick={inspectPick.dom}
              selectedId={selectedId}
              propsOverride={
                inspectPick.fiberId === selectedId ? inspectPick.props : undefined
              }
              snapshot={snapshot}
              tree={tree}
              onSelect={selectNode}
            />
          )}
          {viewMode !== 'inspect' && (
            <FlowPanel
              selectedId={selectedId}
              snapshot={snapshot}
              tree={tree}
              onSelect={selectNode}
            />
          )}
        </div>
      </div>

      <div
        style={{
          padding: '6px 12px',
          opacity: 0.5,
          borderTop: '1px solid #2f333c',
          fontSize: 11,
        }}
      >
        검색 / ⌖ pick → <b>출처</b> 탭 · Alt+C pick · Ctrl+` · Alt+F
      </div>
    </div>
  );
};
