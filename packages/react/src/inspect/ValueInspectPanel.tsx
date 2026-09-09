import { useMemo, useState, type CSSProperties } from 'react';
import { listRecentHttpCalls, type GraphSnapshot } from '@dataflow-viz/core';

import { getFiberById } from '../fiber/fiber-registry';
import { resolveFiberSourceLocation } from '../fiber/resolve-source';
import { useDataflowViz } from '../provider/DataflowVizProvider';
import { collectApiCacheEntries } from '../provenance/api-cache';
import { resolveDomMatch, type ResolvedPropSource } from '../provenance/resolve';
import {
  buildBackendShareText,
  buildViaChain,
  formatDevtoolsSource,
  formatSourceFileLabel,
  shortFile,
  type DebugSourceLocation,
  type ValueTraceHop,
} from '../provenance/value-trace';
import type { DomPickTarget } from './dom-value';
import { matchPropFromDomText } from './dom-value';

type TreeLike = {
  byId: Map<string, import('@dataflow-viz/core').ComponentNode>;
  parent: Map<string, string>;
  nameById: Map<string, string>;
};

const card: CSSProperties = {
  border: '1px solid #3a4250',
  borderRadius: 12,
  padding: '14px 16px',
  background: '#141920',
};

const mono: CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 12,
  wordBreak: 'break-all' as const,
};

const sectionLabel: CSSProperties = {
  fontSize: 11,
  opacity: 0.5,
  marginBottom: 4,
};

const hopTone = (kind: ValueTraceHop['kind']): CSSProperties => {
  const map = {
    api: { border: '#4a4030', bg: '#221c14' },
    context: { border: '#403055', bg: '#1e1828' },
    state: { border: '#3d4a55', bg: '#1a2228' },
    transform: { border: '#4a3d55', bg: '#1f1828' },
    prop: { border: '#3d4555', bg: '#1a1f28' },
    render: { border: '#3d5240', bg: '#1a2420' },
  };
  const palette = map[kind];
  return {
    border: `1px solid ${palette.border}`,
    borderRadius: 10,
    padding: '10px 12px',
    background: palette.bg,
  };
};

const hopKindLabel = (kind: ValueTraceHop['kind']): string => {
  if (kind === 'api') {
    return 'API 응답';
  }
  if (kind === 'context') {
    return 'Context / store';
  }
  if (kind === 'state') {
    return '상태 (useState / hook)';
  }
  if (kind === 'transform') {
    return 'mapper · 변환';
  }
  if (kind === 'prop') {
    return 'props 전달';
  }
  return '화면 렌더';
};

const TraceHopCard = ({
  hop,
  onSelect,
}: {
  hop: ValueTraceHop;
  onSelect: (id: string) => void;
}) => (
  <button
    type="button"
    onClick={() => hop.componentId && onSelect(hop.componentId)}
    style={{
      ...hopTone(hop.kind),
      width: '100%',
      textAlign: 'left',
      cursor: hop.componentId ? 'pointer' : 'default',
      color: 'inherit',
    }}
  >
    <div style={{ fontSize: 11, opacity: 0.55, marginBottom: 4 }}>{hopKindLabel(hop.kind)}</div>
    <div style={{ fontWeight: 700, fontSize: 14 }}>{hop.label}</div>
    {hop.fieldPath && (
      <div style={{ ...mono, color: '#a8b4c8', marginTop: 6 }}>{hop.fieldPath}</div>
    )}
    {hop.valuePreview && hop.valuePreview !== 'undefined' && (
      <div
        style={{
          ...mono,
          color: '#d7dce4',
          marginTop: 6,
          padding: '6px 8px',
          background: '#0d1014',
          borderRadius: 6,
          border: '1px solid #2a3038',
        }}
      >
        {hop.valuePreview}
        {(hop.valuePreview.includes('…') || hop.valuePreview.includes(', …')) && (
          <div style={{ fontSize: 10, opacity: 0.45, marginTop: 4 }}>
            요약 미리보기 — 전체 객체는 API/Context path를 참고하세요
          </div>
        )}
      </div>
    )}
    {hop.relatedFields && hop.relatedFields.length > 1 && (
      <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
        {hop.relatedFields.map((field) => (
          <div key={field.fieldPath} style={{ ...mono, color: '#d7dce4', fontSize: 11 }}>
            {field.fieldPath}
            {field.role ? <span style={{ opacity: 0.5 }}> · {field.role}</span> : null}
            {field.valuePreview ? ` = ${field.valuePreview}` : ''}
          </div>
        ))}
      </div>
    )}
    {hop.transform && (
      <div style={{ fontSize: 11, color: '#d4a5ff', marginTop: 6, opacity: 0.9 }}>
        ↳ {hop.transform}
      </div>
    )}
  </button>
);

const copyToClipboard = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
      return true;
    } catch {
      return false;
    }
  }
};

const CopyIconButton = ({
  text,
  title,
}: {
  text: string;
  title: string;
}) => {
  const [copied, setCopied] = useState(false);
  const onCopy = async () => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onCopy}
      style={{
        flexShrink: 0,
        border: '1px solid #3a4250',
        borderRadius: 6,
        background: copied ? '#2d4a2d' : '#1a1f28',
        color: copied ? '#a8e6a0' : '#a8b4c8',
        cursor: 'pointer',
        padding: '4px 8px',
        fontSize: 11,
        fontWeight: 650,
      }}
    >
      {copied ? '복사됨' : '복사'}
    </button>
  );
};

/** Compact source row: name + short path + copy (full path on clipboard). */
const SourceCard = ({
  componentName,
  debugSource,
  fallbackFileName,
}: {
  componentName: string;
  debugSource: DebugSourceLocation | null;
  fallbackFileName?: string;
}) => {
  const copyPath = debugSource
    ? formatDevtoolsSource(debugSource)
    : fallbackFileName || undefined;
  const shortPath = debugSource
    ? formatSourceFileLabel(
        debugSource.fileName,
        debugSource.lineNumber,
        debugSource.columnNumber,
      )
    : fallbackFileName
      ? formatSourceFileLabel(fallbackFileName) ?? shortFile(fallbackFileName)
      : undefined;

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '8px 12px',
        border: '1px solid #2d4a6a',
        borderRadius: 10,
        background: '#121820',
      }}
    >
      <div style={{ fontSize: 11, opacity: 0.5, flexShrink: 0 }}>Source</div>
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
        }}
      >
        <div
          style={{
            fontWeight: 700,
            fontSize: 13,
            color: '#e8eaed',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {componentName}
        </div>
        <div
          style={{
            ...mono,
            color: shortPath ? '#9cdcfe' : '#8a9099',
            fontSize: 11,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={copyPath ?? undefined}
        >
          {shortPath ?? '경로 없음'}
        </div>
      </div>
      {copyPath && <CopyIconButton text={copyPath} title="소스 경로 복사" />}
    </div>
  );
};

/** Summary: click value + API (endpoint · payload · response path) + Via. */
const SummaryCard = ({
  pickPreview,
  hops,
  shareText,
  cacheDebug,
}: {
  pickPreview: string;
  hops: ValueTraceHop[];
  shareText: string | null;
  cacheDebug?: { http: number; queries: number; withData: number };
}) => {
  const [copied, setCopied] = useState(false);
  const apiHop = hops.find((hop) => hop.kind === 'api');
  const via = useMemo(() => buildViaChain(hops), [hops]);
  const responsePath = (apiHop?.fieldPath ?? '').replace(/^response\./, '') || '(unknown)';
  const pathLabel =
    apiHop?.pathConfidence === 'estimated'
      ? 'Response path (estimated — verify)'
      : 'Response path';
  const relatedCount = apiHop?.relatedFields?.length ?? 0;

  const onCopy = async () => {
    if (!shareText) {
      return;
    }
    const ok = await copyToClipboard(shareText);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div style={{ ...card, borderColor: '#5a4a28', background: '#1a1610' }}>
      <div style={sectionLabel}>클릭한 화면 값</div>
      <div
        style={{
          fontSize: 16,
          fontWeight: 650,
          color: '#e8eaed',
          lineHeight: 1.45,
          wordBreak: 'break-word',
          marginBottom: 12,
        }}
      >
        {pickPreview}
      </div>

      {apiHop ? (
        <div style={{ marginBottom: via.chain ? 14 : 0 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: 12,
              marginBottom: 8,
            }}
          >
            <div>
              <div style={sectionLabel}>1. API 원천</div>
              <div style={{ fontWeight: 700, fontSize: 15, color: '#f0d9a0' }}>
                {apiHop.endpointName ?? apiHop.label}
              </div>
            </div>
            {shareText && (
              <button
                type="button"
                onClick={onCopy}
                style={{
                  flexShrink: 0,
                  border: '1px solid #6a5a38',
                  borderRadius: 8,
                  background: copied ? '#2d4a2d' : '#2a2418',
                  color: '#f0d9a0',
                  cursor: 'pointer',
                  padding: '8px 12px',
                  fontWeight: 650,
                  fontSize: 12,
                }}
              >
                {copied ? '복사됨' : 'API 복사'}
              </button>
            )}
          </div>

          <div style={{ marginBottom: 10 }}>
            <div style={{ ...sectionLabel, marginBottom: 4 }}>Payload</div>
            <pre
              style={{
                ...mono,
                margin: 0,
                padding: '8px 10px',
                background: '#0d1014',
                borderRadius: 8,
                border: '1px solid #2a3038',
                color: '#d7dce4',
                maxHeight: 160,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
              }}
            >
              {apiHop.payloadJson ?? '(unknown)'}
            </pre>
          </div>

          <div style={{ ...sectionLabel, marginBottom: 4 }}>{pathLabel}</div>
          <div style={{ fontSize: 10, opacity: 0.45, marginBottom: 6, lineHeight: 1.4 }}>
            클릭한 DOM 텍스트에 나타난 필드만 표시합니다. 컴포넌트 props/API 전체 덤프가 아닙니다
            {relatedCount >= 8 ? ' · related 최대 8개' : ''}.
          </div>
          {apiHop.relatedFields && apiHop.relatedFields.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {apiHop.relatedFields.map((field) => (
                <div key={field.fieldPath} style={{ ...mono, color: '#9cdcfe' }}>
                  {field.fieldPath.replace(/^response\./, '')}
                  {field.valuePreview ? (
                    <span style={{ color: '#d7dce4' }}> = {field.valuePreview}</span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <div
              style={{
                ...mono,
                color: apiHop.pathConfidence === 'estimated' ? '#e6c07b' : '#9cdcfe',
              }}
            >
              {responsePath}
            </div>
          )}
        </div>
      ) : (
        <div style={{ marginBottom: 14 }}>
          <div style={{ ...sectionLabel, opacity: 0.7 }}>1. API 원천 — 아직 찾지 못함</div>
          {cacheDebug ? (
            <div style={{ fontSize: 11, color: '#6a7382', marginTop: 4 }}>
              cache http={cacheDebug.http} · queries={cacheDebug.queries} · data=
              {cacheDebug.withData}
            </div>
          ) : null}
        </div>
      )}

      {(via.chain || via.transforms.length > 0) && (
        <div>
          <div style={sectionLabel}>2. 전달 · 가공 경로</div>
          {via.chain ? (
            <div style={{ ...mono, color: '#c8d0dc', lineHeight: 1.5 }}>{via.chain}</div>
          ) : null}
          {via.transforms.map((transform) => (
            <div
              key={transform}
              style={{ fontSize: 11, color: '#d4a5ff', marginTop: 4, opacity: 0.9 }}
            >
              ↳ {transform}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export type ValueInspectPanelProps = {
  selectedId: string;
  snapshot: GraphSnapshot;
  tree: TreeLike;
  pick: DomPickTarget;
  /** memoizedProps captured at pick — used when fiber registry is empty */
  propsOverride?: Record<string, unknown>;
  matchedProp?: string;
  nestedPath?: string;
  onSelect: (id: string) => void;
};

export const ValueInspectPanel = ({
  selectedId,
  snapshot,
  tree,
  pick,
  propsOverride,
  matchedProp,
  nestedPath,
  onSelect,
}: ValueInspectPanelProps) => {
  const [detailOpen, setDetailOpen] = useState(false);
  const { getPinnedFiber } = useDataflowViz();

  const component = tree.byId.get(selectedId);
  const componentName = component?.name ?? tree.nameById.get(selectedId) ?? selectedId;

  const liveProps = getFiberById(selectedId)?.memoizedProps ?? null;
  const effectiveProps = liveProps ?? propsOverride ?? null;
  const pinnedFiber = getPinnedFiber();

  const propMatch = useMemo(() => {
    if (matchedProp) {
      return {
        propName: matchedProp,
        nestedPath,
        score: 1000,
        ownerFiberId: selectedId,
        matchKind: 'prop' as const,
      };
    }
    return matchPropFromDomText(
      selectedId,
      pick.text,
      component?.propsSummary,
      effectiveProps,
    );
  }, [matchedProp, nestedPath, component, selectedId, pick.text, effectiveProps]);

  const resolveId = propMatch?.ownerFiberId ?? selectedId;
  const ownerName =
    propMatch?.ownerName && propMatch.ownerName !== componentName
      ? propMatch.ownerName
      : tree.nameById.get(resolveId) ?? tree.byId.get(resolveId)?.name ?? componentName;

  const debugSource = useMemo(() => {
    const ownerFiber = getFiberById(resolveId);
    const fromOwner = resolveFiberSourceLocation(ownerFiber);
    if (fromOwner) {
      return fromOwner;
    }
    const selectedFiber = getFiberById(selectedId);
    return resolveFiberSourceLocation(selectedFiber);
  }, [resolveId, selectedId]);

  const fallbackFileName =
    tree.byId.get(resolveId)?.fileName ?? component?.fileName;

  const fileLabelForShare = debugSource
    ? formatDevtoolsSource(debugSource)
    : fallbackFileName;

  const resolvedProp = useMemo((): ResolvedPropSource | null => {
    if (!propMatch?.propName) {
      return null;
    }
    return resolveDomMatch(
      propMatch,
      resolveId,
      snapshot,
      tree,
      pick.text,
      effectiveProps,
      pinnedFiber,
    );
  }, [resolveId, snapshot, tree, pick.text, propMatch, effectiveProps, pinnedFiber]);

  const cacheDebug = useMemo(() => {
    const queries = collectApiCacheEntries(undefined, pinnedFiber ?? getFiberById(resolveId));
    const http = listRecentHttpCalls().length;
    const withData = queries.filter((entry) => entry.data != null).length;
    return { http, queries: queries.length, withData };
  }, [pinnedFiber, resolveId, resolvedProp]);

  const valueTrace = resolvedProp?.valueTrace ?? [];
  // Detail omits API hops — already shown in summary
  const orderedTrace = useMemo(() => {
    const state = valueTrace.filter((hop) => hop.kind === 'state');
    const ctx = valueTrace.filter((hop) => hop.kind === 'context' || hop.kind === 'transform');
    const flow = valueTrace.filter((hop) => hop.kind === 'prop' || hop.kind === 'render');
    return [...state, ...ctx, ...flow];
  }, [valueTrace]);

  const shareText = useMemo(
    () =>
      buildBackendShareText(valueTrace, {
        componentName: ownerName,
        fileLabel: fileLabelForShare,
      }),
    [valueTrace, ownerName, fileLabelForShare],
  );

  const fiberReady = !!liveProps || !!propsOverride || !!propMatch?.ownerFiberId;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 620 }}>
      <SourceCard
        componentName={ownerName}
        debugSource={debugSource}
        fallbackFileName={fallbackFileName}
      />

      <SummaryCard
        pickPreview={pick.preview}
        hops={valueTrace}
        shareText={shareText}
        cacheDebug={cacheDebug}
      />

      {!propMatch && (
        <div style={{ ...card, lineHeight: 1.55, fontSize: 13, opacity: 0.85 }}>
          {!fiberReady && (
            <>
              이 컴포넌트 fiber가 아직 스냅샷에 없습니다. 잠시 후 다시 pick 하거나, 패널을 연 채로
              한 번 더 클릭해 보세요.
              <br />
            </>
          )}
          클릭한 텍스트와 <b>일치하는 prop 값</b>을 찾지 못했습니다.
          <br />
          · 하드코딩/CSS/아이콘일 수 있습니다.
          <br />· 또는 값이 format/moment로 변환되어 원본과 문자열이 다를 수 있습니다.
        </div>
      )}

      {propMatch && (
        <div>
          <button
            type="button"
            onClick={() => setDetailOpen((open) => !open)}
            style={{
              width: '100%',
              textAlign: 'left',
              border: '1px solid #3a4250',
              borderRadius: 10,
              background: '#141920',
              color: 'inherit',
              cursor: 'pointer',
              padding: '10px 14px',
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            {detailOpen ? '▾ 상세 접기' : '▸ 상세 펼치기'}
            <span style={{ opacity: 0.45, fontWeight: 400, marginLeft: 8 }}>
              전달 경로 · 매칭 prop
            </span>
          </button>

          {detailOpen && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 12 }}>
              <div>
                <div style={{ fontSize: 12, opacity: 0.55, marginBottom: 6 }}>
                  값 추적 · state → Context → props → 화면
                </div>
                {orderedTrace.length === 0 && (
                  <div
                    style={{
                      ...card,
                      opacity: 0.8,
                      marginBottom: 10,
                      lineHeight: 1.55,
                      fontSize: 13,
                    }}
                  >
                    전달 경로 hop이 없습니다. (API는 위 요약 카드 참고)
                  </div>
                )}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
                  {orderedTrace.map((hop, index) => (
                    <div key={`${hop.kind}-${hop.label}-${hop.fieldPath ?? index}`}>
                      {index > 0 && (
                        <div
                          style={{
                            textAlign: 'center',
                            color: '#5c6578',
                            fontSize: 13,
                            padding: '4px 0',
                          }}
                        >
                          ↓
                        </div>
                      )}
                      <TraceHopCard hop={hop} onSelect={onSelect} />
                    </div>
                  ))}
                </div>
              </div>

              <div style={card}>
                <div style={sectionLabel}>매칭 prop</div>
                <div style={{ fontWeight: 700, color: '#9cdcfe', fontSize: 15 }}>
                  {propMatch.matchKind === 'context'
                    ? 'context'
                    : propMatch.matchKind === 'rtk'
                      ? 'api cache'
                      : 'prop'}{' '}
                  · {propMatch.propName}
                  {propMatch.nestedPath && (
                    <span style={{ opacity: 0.5, fontWeight: 400 }}> · {propMatch.nestedPath}</span>
                  )}
                  {(propMatch.contextName || propMatch.endpointName) && (
                    <div style={{ opacity: 0.55, fontWeight: 400, fontSize: 12, marginTop: 4 }}>
                      {propMatch.endpointName ?? propMatch.contextName}
                    </div>
                  )}
                  {propMatch.relatedFields && propMatch.relatedFields.length > 1 && (
                    <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {propMatch.relatedFields.map((field) => (
                        <div
                          key={field.path}
                          style={{
                            fontFamily:
                              'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                            fontSize: 12,
                            fontWeight: 400,
                            color: '#d7dce4',
                          }}
                        >
                          {field.path}
                          {field.role ? (
                            <span style={{ opacity: 0.5 }}> · {field.role}</span>
                          ) : null}
                          {field.value !== undefined ? ` = ${field.value}` : ''}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
