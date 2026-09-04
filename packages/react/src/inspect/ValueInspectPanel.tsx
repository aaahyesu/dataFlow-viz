import { useMemo, useState, type CSSProperties } from 'react';
import type { GraphSnapshot } from '@dataflow-viz/core';

import { getFiberById } from '../fiber/fiber-registry';
import { resolveDomMatch, type ResolvedPropSource } from '../provenance/resolve';
import {
  buildBackendShareText,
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

const BackendShareCard = ({ hops }: { hops: ValueTraceHop[] }) => {
  const [copied, setCopied] = useState(false);
  const apiHop = hops.find((hop) => hop.kind === 'api');
  const contextHop = hops.find((hop) => hop.kind === 'context');
  const shareText = useMemo(() => buildBackendShareText(hops), [hops]);
  const responsePath = (apiHop?.fieldPath ?? '').replace(/^response\./, '') || '(unknown)';
  const pathLabel =
    apiHop?.pathConfidence === 'estimated'
      ? 'Response path (estimated — verify)'
      : 'Response path';

  if (!apiHop || !shareText) {
    return null;
  }

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      const area = document.createElement('textarea');
      area.value = shareText;
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div style={{ ...card, borderColor: '#5a4a28', background: '#1a1610' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 10,
        }}
      >
        <div>
          <div style={{ fontSize: 12, opacity: 0.55 }}>백엔드 공유 · API / payload / path</div>
          <div style={{ fontWeight: 700, fontSize: 15, marginTop: 4, color: '#f0d9a0' }}>
            {apiHop.endpointName ?? apiHop.label}
          </div>
          {contextHop && (
            <div style={{ fontSize: 11, opacity: 0.55, marginTop: 4 }}>
              via Context · {contextHop.label}
              {contextHop.fieldPath ? ` · ${contextHop.fieldPath}` : ''}
            </div>
          )}
        </div>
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
          {copied ? '복사됨' : '복사'}
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div>
          <div style={{ fontSize: 11, opacity: 0.5, marginBottom: 4 }}>Payload</div>
          <pre
            style={{
              ...mono,
              margin: 0,
              padding: '8px 10px',
              background: '#0d1014',
              borderRadius: 8,
              border: '1px solid #2a3038',
              color: '#d7dce4',
              maxHeight: 140,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
            }}
          >
            {apiHop.payloadJson ?? '(unknown)'}
          </pre>
        </div>
        <div>
          <div style={{ fontSize: 11, opacity: 0.5, marginBottom: 4 }}>{pathLabel}</div>
          {apiHop.relatedFields && apiHop.relatedFields.length > 1 ? (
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
      </div>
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
  const component = tree.byId.get(selectedId);
  const componentName = component?.name ?? tree.nameById.get(selectedId) ?? selectedId;

  const liveProps = getFiberById(selectedId)?.memoizedProps ?? null;
  const effectiveProps = liveProps ?? propsOverride ?? null;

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

  // When match lives on a child/ancestor (e.g. Page → FeaturePanel), resolve there
  const resolveId = propMatch?.ownerFiberId ?? selectedId;

  const resolvedProp = useMemo((): ResolvedPropSource | null => {
    if (!propMatch?.propName) {
      return null;
    }
    return resolveDomMatch(propMatch, resolveId, snapshot, tree, pick.text);
  }, [resolveId, snapshot, tree, pick.text, propMatch]);

  const valueTrace = resolvedProp?.valueTrace ?? [];
  const orderedTrace = useMemo(() => {
    const api = valueTrace.filter((hop) => hop.kind === 'api');
    const state = valueTrace.filter((hop) => hop.kind === 'state');
    const ctx = valueTrace.filter((hop) => hop.kind === 'context' || hop.kind === 'transform');
    const flow = valueTrace.filter((hop) => hop.kind === 'prop' || hop.kind === 'render');
    return [...api, ...state, ...ctx, ...flow];
  }, [valueTrace]);
  const fiberReady = !!liveProps || !!propsOverride || !!propMatch?.ownerFiberId;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 620 }}>
      <BackendShareCard hops={valueTrace} />

      <div>
        <div style={{ fontSize: 12, opacity: 0.55, marginBottom: 6 }}>클릭한 화면 값</div>
        <div style={{ ...card, borderColor: '#2d4a6a' }}>
          <div
            style={{
              fontSize: 16,
              fontWeight: 650,
              color: '#e8eaed',
              lineHeight: 1.45,
              wordBreak: 'break-word',
            }}
          >
            {pick.preview}
          </div>
          <div style={{ opacity: 0.5, fontSize: 12, marginTop: 8 }}>
            &lt;{pick.tag}&gt; · {componentName}
            {propMatch?.ownerName && propMatch.ownerName !== componentName && (
              <span> → 데이터: {propMatch.ownerName}</span>
            )}
            {propMatch?.matchKind === 'context' && propMatch.contextName && (
              <span> · {propMatch.contextName}</span>
            )}
          </div>
        </div>
      </div>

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
          <div style={{ fontSize: 12, opacity: 0.55, marginBottom: 6 }}>
            값 추적 · 1순위 API 응답 → 2순위 Context/store → props → 화면
          </div>
          {orderedTrace.length === 0 && (
            <div style={{ ...card, opacity: 0.8, marginBottom: 10, lineHeight: 1.55, fontSize: 13 }}>
              prop <b>{propMatch.propName}</b>은 매칭됐지만 API/Context 출처를 아직 못 찾았습니다.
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
      )}

      {propMatch && (
        <div style={card}>
          <div style={{ fontSize: 12, opacity: 0.55, marginBottom: 6 }}>매칭 prop</div>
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
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                      fontSize: 12,
                      fontWeight: 400,
                      color: '#d7dce4',
                    }}
                  >
                    {field.path}
                    {field.role ? <span style={{ opacity: 0.5 }}> · {field.role}</span> : null}
                    {field.value !== undefined ? ` = ${field.value}` : ''}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
