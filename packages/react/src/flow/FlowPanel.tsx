import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import type { GraphSnapshot, SourceNode } from '@dataflow-viz/core';

import {
  isAppDataContextName,
  isFrameworkContextName,
  traceInboundFlow,
  traceOutboundFlow,
  type FlowHop,
  type InboundFlow,
} from '../flow/trace';
import type { PropDataSource } from '../provenance/resolve';

type TreeLike = {
  byId: Map<
    string,
    {
      id: string;
      name: string;
      fileName?: string;
      hookTypes?: string[];
      propsSummary: Record<string, unknown>;
    }
  >;
  parent: Map<string, string>;
  children: Map<string, string[]>;
  nameById: Map<string, string>;
};

const card: CSSProperties = {
  border: '1px solid #3a4250',
  borderRadius: 10,
  padding: '10px 12px',
  background: '#1a1f28',
  minWidth: 0,
};

const arrowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: '#7d8799',
  fontSize: 12,
  padding: '4px 0',
  gap: 8,
};

const chip = (active?: boolean): CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  borderRadius: 999,
  padding: '2px 8px',
  fontSize: 11,
  background: active ? '#2d3f55' : '#252a33',
  color: '#c5cedb',
  border: '1px solid #3f4450',
});

const smallBtn: CSSProperties = {
  border: '1px solid #3f4450',
  borderRadius: 6,
  background: '#252a33',
  color: '#e8eaed',
  cursor: 'pointer',
  padding: '4px 8px',
  fontSize: 12,
};

const HopCard = ({
  hop,
  selected,
  onSelect,
}: {
  hop: FlowHop;
  selected?: boolean;
  onSelect: (id: string) => void;
}) => {
  const isSource = hop.kind === 'source';
  const isContext = hop.kind === 'context';
  return (
    <button
      type="button"
      onClick={() => onSelect(hop.id)}
      style={{
        ...card,
        width: '100%',
        textAlign: 'left',
        cursor: 'pointer',
        color: 'inherit',
        borderColor: selected ? '#5b9fd4' : '#3a4250',
        background: selected ? '#203040' : '#1a1f28',
      }}
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4 }}>
        <span style={chip(true)}>
          {isSource ? hop.sourceKind : isContext ? 'context' : 'component'}
        </span>
        {isSource && hop.status && <span style={chip()}>{hop.status}</span>}
      </div>
      <div
        style={{
          fontWeight: 650,
          fontSize: 14,
          color: isSource ? '#e6c07b' : isContext ? '#c3a6ff' : '#7ee0c5',
          wordBreak: 'break-word',
        }}
      >
        {hop.label}
      </div>
      {hop.kind === 'component' && hop.fileName && (
        <div style={{ opacity: 0.45, fontSize: 11, marginTop: 4 }}>
          {hop.fileName.replace(/\\/g, '/').split('/').slice(-2).join('/')}
        </div>
      )}
      {hop.kind === 'source' && hop.viaComponentName && (
        <div style={{ opacity: 0.55, fontSize: 11, marginTop: 4 }}>
          read by {hop.viaComponentName}
        </div>
      )}
    </button>
  );
};

const EmptyHint = ({ children }: { children: ReactNode }) => (
  <div
    style={{
      ...card,
      opacity: 0.75,
      lineHeight: 1.55,
      fontSize: 13,
      borderStyle: 'dashed',
    }}
  >
    {children}
  </div>
);

const sourceChipColor = (kind: PropDataSource['kind']): string => {
  if (kind === 'rtk' || kind === 'local-hook') {
    return '#e6c07b';
  }
  if (kind === 'context') {
    return '#c3a6ff';
  }
  if (kind === 'parent') {
    return '#7ee0c5';
  }
  return '#9aa4b5';
};

const SourceBadge = ({ source }: { source: PropDataSource }) => (
  <span
    style={{
      ...chip(),
      color: sourceChipColor(source.kind),
      borderColor: '#4a5568',
    }}
  >
    {source.kind === 'rtk' || source.kind === 'local-hook' ? 'API' : source.kind}
    {' · '}
    {source.label}
    {source.confidence === 'heuristic' || source.confidence === 'name' ? ' ~' : ''}
  </span>
);

const InboundFlowView = ({
  flow,
  selectedId,
  onSelect,
}: {
  flow: InboundFlow;
  selectedId: string;
  onSelect: (id: string) => void;
}) => {
  const [showFrameworkContexts, setShowFrameworkContexts] = useState(false);

  const appContexts = useMemo(
    () =>
      flow.contexts.filter(
        ({ context, distance }) =>
          !isFrameworkContextName(context.name) &&
          (distance === 0 || isAppDataContextName(context.name) || distance <= 2),
      ),
    [flow.contexts],
  );

  const frameworkContexts = useMemo(
    () => flow.contexts.filter(({ context }) => isFrameworkContextName(context.name)),
    [flow.contexts],
  );

  const propCount = Object.keys(flow.selected.propsSummary).length;
  const resolvedCount = flow.propSources.filter((item) =>
    item.sources.some(
      (source) => source.kind === 'rtk' || source.kind === 'local-hook' || source.kind === 'context',
    ),
  ).length;
  const hasDataSignal =
    resolvedCount > 0 ||
    flow.propLineages.length > 0 ||
    flow.sources.length > 0 ||
    propCount > 0 ||
    appContexts.length > 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <div style={{ fontSize: 12, opacity: 0.55, marginBottom: 4 }}>DATA INTO</div>
        <div style={{ fontSize: 18, fontWeight: 700, color: '#7ee0c5' }}>{flow.selected.name}</div>
        {flow.selected.fileName && (
          <div style={{ opacity: 0.45, fontSize: 12, marginTop: 4 }}>
            {flow.selected.fileName.replace(/\\/g, '/').split('/').slice(-2).join('/')}
          </div>
        )}
      </div>

      {!hasDataSignal && (
        <EmptyHint>
          <b>데이터 출처</b>를 아직 찾지 못했습니다.
          <br />
          · RTK Query / Context / 부모 props 중 하나여야 합니다.
          <br />
          · Redux Provider 아래에서 ⌖ pick 하면 RTK 캐시와 연결됩니다.
        </EmptyHint>
      )}

      <section>
        <div style={{ fontWeight: 650, marginBottom: 8, fontSize: 13 }}>
          데이터 출처 ({resolvedCount}/{flow.propSources.length || propCount})
        </div>
        {flow.propSources.length === 0 && propCount === 0 && (
          <EmptyHint>전달받은 props가 없습니다. Context/API를 직접 읽는 컴포넌트일 수 있습니다.</EmptyHint>
        )}
        <div style={{ display: 'grid', gap: 10 }}>
          {flow.propSources.map((item) => (
            <div
              key={item.propName}
              style={{
                ...card,
                borderColor: item.sources.length > 0 ? '#3d5240' : '#3a4250',
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 14, color: '#9cdcfe', marginBottom: 6 }}>
                {item.propName}
                {item.typeLabel && (
                  <span style={{ opacity: 0.45, fontWeight: 400 }}> · {item.typeLabel}</span>
                )}
              </div>
              {item.preview && (
                <div style={{ opacity: 0.55, fontSize: 12, marginBottom: 8 }}>{item.preview}</div>
              )}
              <div
                style={{
                  fontSize: 13,
                  color: '#d7dce4',
                  marginBottom: item.sources.length > 0 ? 8 : 0,
                  wordBreak: 'break-word',
                }}
              >
                {item.chain}
              </div>
              {item.sources.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {item.sources.map((source) => (
                    <button
                      key={`${source.kind}-${source.sourceId ?? source.label}-${source.viaComponentId ?? ''}`}
                      type="button"
                      onClick={() => {
                        if (source.sourceId) {
                          onSelect(source.sourceId);
                        } else if (source.viaComponentId) {
                          onSelect(source.viaComponentId);
                        }
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        padding: 0,
                        cursor: source.sourceId || source.viaComponentId ? 'pointer' : 'default',
                      }}
                    >
                      <SourceBadge source={source} />
                    </button>
                  ))}
                </div>
              )}
              {item.sources.length === 0 && (
                <div style={{ opacity: 0.45, fontSize: 12 }}>출처 미확인 — 부모·Context·API 이름으로 추정 실패</div>
              )}
            </div>
          ))}
        </div>
      </section>

      {appContexts.length > 0 && (
        <section>
          <div style={{ fontWeight: 650, marginBottom: 8, fontSize: 13 }}>
            Context ({appContexts.length})
          </div>
          <div style={{ display: 'grid', gap: 8 }}>
            {appContexts.map(({ context, readerName, distance }) => (
              <div key={context.id} style={card}>
                <div style={{ color: '#c3a6ff', fontWeight: 600 }}>{context.name}</div>
                <div style={{ opacity: 0.55, fontSize: 12, marginTop: 4 }}>
                  {distance === 0 ? 'read here' : `via ${readerName} (${distance}↑)`}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {frameworkContexts.length > 0 && (
        <section>
          <button
            type="button"
            style={smallBtn}
            onClick={() => setShowFrameworkContexts((value) => !value)}
          >
            {showFrameworkContexts ? 'hide' : 'show'} framework context ({frameworkContexts.length})
          </button>
          {showFrameworkContexts && (
            <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
              {frameworkContexts.map(({ context, readerName, distance }) => (
                <div key={context.id} style={{ ...card, opacity: 0.55 }}>
                  <div style={{ fontWeight: 600 }}>{context.name}</div>
                  <div style={{ fontSize: 12, marginTop: 4 }}>
                    framework · via {readerName} ({distance}↑)
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <details>
        <summary style={{ cursor: 'pointer', fontWeight: 650, fontSize: 13, opacity: 0.75 }}>
          고급: prop lineages ({flow.propLineages.length}) · API links ({flow.sources.length})
        </summary>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 12 }}>
          {flow.propLineages.length === 0 && (
            <EmptyHint>
              부모→자식 <b>동일 참조 props</b> 전달이 감지되지 않았습니다. 이름 매칭(`~`)은 위 출처 패널을
              참고하세요.
            </EmptyHint>
          )}
          <div style={{ display: 'grid', gap: 14 }}>
            {flow.propLineages.map((lineage) => (
              <div
                key={`${lineage.incomingPath}-${lineage.summary}`}
                style={{
                  border: '1px solid #303846',
                  borderRadius: 12,
                  padding: 12,
                  background: '#141920',
                }}
              >
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                  <span style={chip(true)}>prop</span>
                  <span style={{ color: '#c3a6ff', fontWeight: 650 }}>{lineage.incomingPath}</span>
                  <span style={{ opacity: 0.45, fontSize: 11 }}>{lineage.incomingKind}</span>
                </div>
                {lineage.hops.map((hop, index) => (
                  <div key={`${hop.id}-${index}`}>
                    {index > 0 && (
                      <div style={arrowStyle}>
                        <span>↓</span>
                        {index === lineage.hops.length - 1 && (
                          <span style={{ color: '#c3a6ff' }}>{lineage.incomingPath}</span>
                        )}
                      </div>
                    )}
                    <HopCard hop={hop} selected={hop.id === selectedId} onSelect={onSelect} />
                  </div>
                ))}
              </div>
            ))}
          </div>

          <section>
            <div style={{ fontWeight: 650, marginBottom: 8, fontSize: 13 }}>
              Raw props ({propCount})
            </div>
            <div style={card}>
              {propCount === 0 && <div style={{ opacity: 0.45 }}>no props</div>}
              {Object.entries(flow.selected.propsSummary).map(([key, summary]) => (
                <div key={key} style={{ marginBottom: 8, fontSize: 13 }}>
                  <div>
                    <span style={{ color: '#9cdcfe', fontWeight: 650 }}>{key}</span>
                    <span style={{ opacity: 0.45 }}> · {summary.kind}</span>
                  </div>
                  {summary.preview && (
                    <div style={{ opacity: 0.7, marginTop: 2 }}>{summary.preview}</div>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section>
            <div style={{ fontWeight: 650, marginBottom: 8, fontSize: 13 }}>
              Linked API sources ({flow.sources.length})
            </div>
            {flow.sources.length === 0 && (
              <EmptyHint>reads edge로 연결된 source가 없습니다.</EmptyHint>
            )}
            <div style={{ display: 'grid', gap: 8 }}>
              {flow.sources.map(({ source, readerName, distance }) => (
                <button
                  key={source.id}
                  type="button"
                  onClick={() => onSelect(source.id)}
                  style={{ ...card, textAlign: 'left', cursor: 'pointer', color: 'inherit' }}
                >
                  <div style={{ display: 'flex', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                    <span style={chip(true)}>{source.kind}</span>
                    <span style={chip()}>{source.status ?? '-'}</span>
                    <span style={chip()}>
                      {distance === 0 ? 'this component' : `${distance}↑ ${readerName}`}
                    </span>
                  </div>
                  <div style={{ color: '#e6c07b', fontWeight: 600, wordBreak: 'break-word' }}>
                    {source.label}
                  </div>
                </button>
              ))}
            </div>
          </section>
        </div>
      </details>
    </div>
  );
};

const OutboundFlowView = ({
  source,
  snapshot,
  tree,
  onSelect,
}: {
  source: SourceNode;
  snapshot: GraphSnapshot;
  tree: TreeLike;
  onSelect: (id: string) => void;
}) => {
  const flow = traceOutboundFlow(source.id, snapshot, tree as never);
  if (!flow) {
    return null;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <div style={{ fontSize: 12, opacity: 0.55, marginBottom: 4 }}>DATA FROM SOURCE</div>
        <div style={{ fontSize: 18, fontWeight: 700, color: '#e6c07b' }}>{source.label}</div>
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <span style={chip(true)}>{source.kind}</span>
          <span style={chip()}>{source.status ?? '-'}</span>
        </div>
      </div>
      {flow.consumers.length === 0 && (
        <EmptyHint>이 source를 직접 읽는 컴포넌트 링크가 없습니다.</EmptyHint>
      )}
      {flow.consumers.map((consumer) => (
        <div key={consumer.componentId} style={{ ...card, borderColor: '#3d4a3a' }}>
          <button
            type="button"
            onClick={() => onSelect(consumer.componentId)}
            style={{
              border: 'none',
              background: 'transparent',
              color: '#7ee0c5',
              fontWeight: 700,
              fontSize: 14,
              cursor: 'pointer',
              padding: 0,
              marginBottom: 8,
            }}
          >
            {consumer.componentName}
          </button>
          {consumer.downstream.slice(0, 20).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelect(item.id)}
              style={{
                display: 'block',
                width: '100%',
                textAlign: 'left',
                border: 'none',
                background: 'transparent',
                color: '#c5cedb',
                cursor: 'pointer',
                padding: '4px 0',
                fontSize: 12,
              }}
            >
              → {item.name}
              {item.viaPath && <span style={{ color: '#c3a6ff' }}> · {item.viaPath}</span>}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
};

export const FlowPanel = ({
  selectedId,
  snapshot,
  tree,
  onSelect,
}: {
  selectedId: string | null;
  snapshot: GraphSnapshot;
  tree: TreeLike;
  onSelect: (id: string) => void;
}) => {
  if (!selectedId) {
    return (
      <div style={{ padding: 20, maxWidth: 520, lineHeight: 1.6, opacity: 0.8 }}>
        <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 8, color: '#e8eaed' }}>
          데이터 유입을 보려면 컴포넌트를 선택하세요
        </div>
        <div style={{ fontSize: 13 }}>
          ⌖ pick → <b>데이터 출처</b> (prop → 부모/Context → RTK API)를 바로 표시합니다.
        </div>
      </div>
    );
  }

  const selectedNode = snapshot.nodes.find((node) => node.id === selectedId);
  if (!selectedNode) {
    return <EmptyHint>선택된 노드가 스냅샷에 없습니다.</EmptyHint>;
  }

  if (selectedNode.type === 'source') {
    return (
      <OutboundFlowView source={selectedNode} snapshot={snapshot} tree={tree} onSelect={onSelect} />
    );
  }

  if (selectedNode.type !== 'component') {
    return (
      <div style={card}>
        <div style={{ color: '#c3a6ff', fontWeight: 700 }}>{selectedNode.name}</div>
      </div>
    );
  }

  const flow = traceInboundFlow(selectedId, snapshot, tree as never);
  if (!flow) {
    return <EmptyHint>흐름을 계산하지 못했습니다.</EmptyHint>;
  }

  return <InboundFlowView flow={flow} selectedId={selectedId} onSelect={onSelect} />;
};
