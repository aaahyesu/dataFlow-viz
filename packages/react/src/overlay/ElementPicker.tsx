import { useEffect, useState, type CSSProperties } from 'react';

import {
  getFiberHighlightRect,
  inspectDomNode,
  type InspectCandidate,
} from '../fiber/from-dom';
import { extractDomPickTarget, pickFiberIdForDomText, type DomPickTarget } from '../inspect/dom-value';
import type { Fiber } from '../fiber/types';

export type DomPickPayload = {
  fiberId: string;
  name: string;
  fiber: Fiber;
  domTarget: DomPickTarget;
};

export type ElementPickerProps = {
  active: boolean;
  onPick: (payload: DomPickPayload) => void;
  onCancel: () => void;
};

type HoverState = {
  name: string;
  rect: DOMRect;
  hint: string;
};

type MenuState = {
  rect: DOMRect;
  candidates: InspectCandidate[];
  recommendedId: string;
  clickedElement: Element;
};

const labelStyle: CSSProperties = {
  position: 'fixed',
  zIndex: 2147483647,
  pointerEvents: 'none',
  background: '#1a73e8',
  color: '#fff',
  fontSize: 12,
  fontFamily: 'ui-sans-serif, system-ui, sans-serif',
  fontWeight: 650,
  padding: '4px 8px',
  borderRadius: 4,
  boxShadow: '0 4px 12px rgba(0,0,0,0.35)',
  maxWidth: 360,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

/**
 * Click-to-inspect: hover preview, click opens ancestor component menu
 * (skips style wrappers by recommending the best-scored parent).
 */
export const ElementPicker = ({ active, onPick, onCancel }: ElementPickerProps) => {
  const [hover, setHover] = useState<HoverState | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);

  useEffect(() => {
    if (!active) {
      setHover(null);
      setMenu(null);
      return;
    }

    const previousCursor = document.body.style.cursor;
    document.body.style.cursor = 'crosshair';

    const onMove = (event: MouseEvent) => {
      if (menu) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) {
        setHover(null);
        return;
      }
      if (target.closest('[data-dataflow-overlay], [data-dataflow-picker]')) {
        setHover(null);
        return;
      }
      const inspected = inspectDomNode(target);
      if (!inspected) {
        setHover(null);
        return;
      }
      const domRect = target.getBoundingClientRect();
      const wrappers = inspected.candidates.filter((item) => item.isWrapper).length;
      setHover({
        name: inspected.name,
        rect: domRect.width > 0 ? domRect : getFiberHighlightRect(inspected.fiber) ?? domRect,
        hint:
          wrappers > 0
            ? `${inspected.name} · 클릭하면 이 요소 / 상위 컴포넌트 선택`
            : '클릭 → 이 요소의 데이터 출처',
      });
    };

    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      // Allow interacting with the candidate menu
      if (target.closest('[data-dataflow-picker-menu]')) {
        return;
      }
      if (target.closest('[data-dataflow-overlay], [data-dataflow-picker]')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const inspected = inspectDomNode(target);
      if (!inspected) {
        return;
      }
      const domTarget = extractDomPickTarget(target);
      const rect = domTarget.rect;

      const rankedFiberId = pickFiberIdForDomText(
        inspected.candidates.map((item) => ({
          fiberId: item.fiberId,
          name: item.name,
          fiber: item.fiber,
        })),
        domTarget.text,
        inspected.fiberId,
      );
      const rankedCandidate =
        inspected.candidates.find((item) => item.fiberId === rankedFiberId) ?? {
          fiberId: inspected.fiberId,
          name: inspected.name,
          fiber: inspected.fiber,
        };
      const primaryFiberId = rankedFiberId;
      const primaryName = rankedCandidate.name;
      const primaryFiber = rankedCandidate.fiber;

      const pickPayload = (fiberId: string, name: string, fiber: Fiber): void => {
        onPick({ fiberId, name, fiber, domTarget });
      };

      const meaningful = inspected.candidates.filter((item) => !item.isWrapper || item.score >= 15);
      if (meaningful.length <= 1 && inspected.candidates.length <= 2) {
        pickPayload(primaryFiberId, primaryName, primaryFiber);
        return;
      }

      setMenu({
        rect,
        candidates: (() => {
          const list = inspected.candidates.slice(0, 12);
          const recommendedId = primaryFiberId;
          return [
            ...list.filter((item) => item.fiberId === recommendedId),
            ...list.filter((item) => item.fiberId !== recommendedId),
          ];
        })(),
        recommendedId: primaryFiberId,
        clickedElement: target,
      });
      setHover(null);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (menu) {
          setMenu(null);
        } else {
          onCancel();
        }
      }
    };

    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      document.body.style.cursor = previousCursor;
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [active, onPick, onCancel, menu]);

  if (!active) {
    return null;
  }

  const rect = hover?.rect ?? menu?.rect;

  return (
    <div data-dataflow-picker="true">
      {rect && (
        <div
          style={{
            position: 'fixed',
            left: rect.left,
            top: rect.top,
            width: Math.max(rect.width, 2),
            height: Math.max(rect.height, 2),
            border: '2px solid #1a73e8',
            background: 'rgba(26, 115, 232, 0.12)',
            zIndex: 2147483645,
            pointerEvents: 'none',
            boxSizing: 'border-box',
          }}
        />
      )}

      {hover && !menu && (
        <div
          style={{
            ...labelStyle,
            left: Math.min(hover.rect.left, window.innerWidth - 370),
            top: Math.max(8, hover.rect.top - 48),
            whiteSpace: 'normal',
            maxWidth: 360,
          }}
        >
          <div>{hover.name}</div>
          <div style={{ fontWeight: 500, opacity: 0.85, fontSize: 11, marginTop: 2 }}>
            {hover.hint}
          </div>
        </div>
      )}

      {menu && (
        <div
          data-dataflow-picker-menu="true"
          style={{
            position: 'fixed',
            left: Math.min(Math.max(8, menu.rect.left), window.innerWidth - 360),
            top: Math.min(menu.rect.bottom + 8, window.innerHeight - 320),
            width: 340,
            maxHeight: 300,
            overflow: 'auto',
            zIndex: 2147483647,
            background: '#151922',
            color: '#e8eaed',
            border: '1px solid #3f4450',
            borderRadius: 10,
            boxShadow: '0 12px 40px rgba(0,0,0,0.45)',
            fontFamily: 'ui-sans-serif, system-ui, sans-serif',
            fontSize: 12,
          }}
        >
          <div style={{ padding: '10px 12px', borderBottom: '1px solid #2f333c', fontWeight: 650 }}>
            데이터를 가져오는 컴포넌트
            <div style={{ fontWeight: 400, opacity: 0.55, marginTop: 4 }}>
              클릭한 요소: &quot;{extractDomPickTarget(menu.clickedElement).preview.slice(0, 40)}&quot;
            </div>
          </div>
          {menu.candidates.map((item, index) => {
            const recommended = item.fiberId === menu.recommendedId;
            return (
              <button
                key={item.fiberId}
                type="button"
                onClick={() => {
                  onPick({
                    fiberId: item.fiberId,
                    name: item.name,
                    fiber: item.fiber,
                    domTarget: extractDomPickTarget(menu.clickedElement),
                  });
                  setMenu(null);
                }}
                style={{
                  display: 'block',
                  width: '100%',
                  textAlign: 'left',
                  border: 'none',
                  borderBottom: '1px solid #232833',
                  background: recommended ? '#1e3348' : 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  padding: '10px 12px',
                }}
              >
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ opacity: 0.4, width: 14 }}>{index + 1}</span>
                  <span
                    style={{
                      fontWeight: 650,
                      color: item.isWrapper ? '#8b93a7' : '#7ee0c5',
                    }}
                  >
                    {item.name}
                  </span>
                  {recommended && (
                    <span
                      style={{
                        marginLeft: 'auto',
                        fontSize: 10,
                        background: '#2d5a87',
                        borderRadius: 999,
                        padding: '1px 6px',
                      }}
                    >
                      추천
                    </span>
                  )}
                  {item.isWrapper && !recommended && (
                    <span style={{ marginLeft: 'auto', opacity: 0.4, fontSize: 10 }}>wrapper</span>
                  )}
                </div>
                <div style={{ opacity: 0.45, marginTop: 4, paddingLeft: 22 }}>
                  {item.propKeys.length > 0
                    ? `props: ${item.propKeys.slice(0, 6).join(', ')}`
                    : 'no props'}
                  {item.fileName
                    ? ` · ${item.fileName.replace(/\\/g, '/').split('/').slice(-2).join('/')}`
                    : ''}
                </div>
              </button>
            );
          })}
          <div style={{ padding: 8 }}>
            <button
              type="button"
              onClick={() => setMenu(null)}
              style={{
                width: '100%',
                border: '1px solid #3f4450',
                borderRadius: 6,
                background: '#252a33',
                color: '#e8eaed',
                cursor: 'pointer',
                padding: '6px 8px',
              }}
            >
              취소
            </button>
          </div>
        </div>
      )}

      {!menu && (
        <div
          style={{
            position: 'fixed',
            left: '50%',
            bottom: 24,
            transform: 'translateX(-50%)',
            zIndex: 2147483647,
            background: '#1c1f26',
            color: '#e8eaed',
            border: '1px solid #3f4450',
            borderRadius: 999,
            padding: '8px 14px',
            fontSize: 12,
            fontFamily: 'ui-sans-serif, system-ui, sans-serif',
            boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
            pointerEvents: 'none',
          }}
        >
          ⌖ 화면 요소 클릭 → API / store 출처 · Esc 취소
        </div>
      )}
    </div>
  );
};
