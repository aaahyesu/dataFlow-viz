// Record the demo-app pick flow into docs/assets/demo.gif (+ a static PNG).
// Usage: `pnpm demo` in another terminal, then `pnpm demo:gif`.
// Env: DEMO_URL (default http://localhost:5177/), CHROME_PATH.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { encodeGif } from './gif.mjs';
import { byText, createRecorder, leafText } from './recorder.mjs';

const assets = fileURLToPath(new URL('../../docs/assets/', import.meta.url));
const [, , gifOut = assets + 'demo.gif', pngOut = assets + 'inspect-result.png'] = process.argv;
const url = process.env.DEMO_URL ?? 'http://localhost:5177/';

const b = await launch({ width: 1200, height: 760 });
const r = createRecorder(b);
try {
  await b.goto(url);
  await sleep(1500);
  await r.setup();
  await r.caption('A React app with dataflow-viz enabled (DEV only)');
  await r.frame(1600);

  await r.caption('1 · Open the overlay');
  let p = await r.centerOf(byText('dataflow-viz'));
  await r.moveTo(...p, 12); await r.click(1200);

  await r.caption('2 · Start “pick” mode');
  p = await r.centerOf(byText('요소 pick', { exact: false }));
  await r.moveTo(...p, 12); await r.click(500);

  await r.caption('3 · Click any value on screen');
  p = await r.centerOf(`document.querySelectorAll('li')[0]`);
  await r.moveTo(p[0] - 60, p[1], 14); await r.frame(700);
  await r.click(1600);

  await r.caption('4 · Choose the component that renders it');
  p = await r.centerOf(leafText('TodoList'));
  await r.moveTo(...p, 10); await r.click(0);
  await r.caption('5 · Traced to its API source + response field path');
  await r.moveTo(1150, 500, 8);
  await r.frame(4500);
  await r.caption('');
  await r.hideCursor();
  writeFileSync(pngOut, await b.shot());
} finally { b.close(); }

const gif = encodeGif(r.frames);
writeFileSync(gifOut, gif);
console.log(`frames=${r.frames.length} gif=${(gif.length / 1024).toFixed(0)}KB → ${gifOut}`);
