// Shared helpers for scripted demo recordings: fake cursor, click ripple, captions, eased moves.
import { sleep } from './cdp.mjs';

const SETUP = `(() => {
  if (document.getElementById('__demo_cursor')) return true;
  const c = document.createElement('div'); c.id = '__demo_cursor';
  c.innerHTML = '<svg width="22" height="28" viewBox="0 0 22 28"><path d="M2 2 L2 22 L7.5 17 L11 25.5 L14.5 24 L11 15.8 L18.5 15.8 Z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  Object.assign(c.style, { position: 'fixed', left: '0px', top: '0px', zIndex: 2147483647, pointerEvents: 'none' });
  const r = document.createElement('div'); r.id = '__demo_ripple';
  Object.assign(r.style, { position: 'fixed', width: '34px', height: '34px', marginLeft: '-17px', marginTop: '-17px', borderRadius: '50%', background: 'rgba(66,133,244,.35)', zIndex: 2147483646, pointerEvents: 'none', opacity: 0 });
  const cap = document.createElement('div'); cap.id = '__demo_caption';
  Object.assign(cap.style, { position: 'fixed', right: '24px', top: '16px', zIndex: 2147483647, pointerEvents: 'none', font: '600 15px ui-sans-serif, system-ui, sans-serif', color: '#fff', background: 'rgba(17,19,24,.88)', padding: '9px 14px', borderRadius: '8px', opacity: 0 });
  // GIF has 256 colors: soft shadows band badly, so drop them while recording.
  const st = document.createElement('style'); st.textContent = '*{box-shadow:none !important}'; document.head.append(st);
  document.body.append(c, r, cap);
  return true;
})()`;

export function createRecorder(b, { x = 600, y = 600 } = {}) {
  const frames = [];
  let cx = x; let cy = y;
  const cursor = (px, py) => b.evaluate(`(() => { const c = document.getElementById('__demo_cursor'); c.style.left = '${px - 2}px'; c.style.top = '${py - 2}px'; })()`);
  const ripple = (px, py, on) => b.evaluate(`(() => { const r = document.getElementById('__demo_ripple'); r.style.left = '${px}px'; r.style.top = '${py}px'; r.style.opacity = ${on ? 1 : 0}; })()`);
  const rec = {
    frames,
    async setup() { await b.evaluate(SETUP); await cursor(cx, cy); },
    caption: (text) => b.evaluate(`(() => { const c = document.getElementById('__demo_caption'); c.textContent = ${JSON.stringify(text)}; c.style.opacity = ${text ? 1 : 0}; })()`),
    hideCursor: () => b.evaluate(`document.getElementById('__demo_cursor')?.remove()`),
    async frame(delay) { frames.push({ png: await b.shot(), delay }); },
    /** Center of the element returned by a JS expression; scrolls it into view first. */
    centerOf: (js, { maxDx = Infinity } = {}) => b.evaluate(`(() => { const el = ${js}; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return [Math.round(r.x + Math.min(r.width / 2, ${maxDx === Infinity ? 'Infinity' : maxDx})), Math.round(r.y + r.height / 2)]; })()`),
    async moveTo(px, py, steps = 10) {
      const sx = cx; const sy = cy;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps; const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        cx = Math.round(sx + (px - sx) * e); cy = Math.round(sy + (py - sy) * e);
        await cursor(cx, cy); await b.mouse('mouseMoved', cx, cy); await rec.frame(40);
      }
    },
    async click(hold = 0, settle = 900) {
      await ripple(cx, cy, true); await rec.frame(160);
      await b.mouse('mousePressed', cx, cy); await b.mouse('mouseReleased', cx, cy);
      await ripple(cx, cy, false); await sleep(settle); await cursor(cx, cy);
      if (hold) await rec.frame(hold);
    },
  };
  return rec;
}

export const byText = (label, { exact = true } = {}) =>
  exact
    ? `[...document.querySelectorAll('button')].filter(x => x.textContent.trim() === ${JSON.stringify(label)}).pop()`
    : `[...document.querySelectorAll('button')].find(x => x.textContent.includes(${JSON.stringify(label)}))`;

/** Leaf element whose trimmed text equals `text` (candidate rows in the pick popup). */
export const leafText = (text) =>
  `[...document.querySelectorAll('*')].filter(x => x.children.length === 0 && x.textContent.trim() === ${JSON.stringify(text)}).pop()`;
