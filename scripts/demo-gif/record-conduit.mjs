// Record dataflow-viz on an unmodified third-party app: the RealWorld "Conduit"
// React + Redux Toolkit example (https://github.com/khaledosman/react-redux-realworld-example-app, MIT).
//
// Setup (outside this repo):
//   1. Clone the app, `npm install` (CYPRESS_INSTALL_BINARY=0 skips Cypress).
//   2. `pnpm pack` core / react / adapter-fetch here and `npm i -D <tgz…>` there.
//   3. Wrap the root in src/index.js:
//        import '@dataflow-viz/adapter-fetch/install';
//        <DataflowVizProvider enabled={process.env.NODE_ENV === 'development'} adapters={[fetchAdapter()]}>
//   4. The app's original API / theme CDNs are gone: set REACT_APP_BACKEND_URL=https://api.realworld.show/api
//      and serve the official theme (realworld assets/theme/styles.css) from public/.
//   5. `npm start` (port 4100), then `pnpm demo:gif:conduit`.
// Env: CONDUIT_URL (default http://localhost:4100/), CHROME_PATH.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { encodeGif } from './gif.mjs';
import { byText, createRecorder, leafText } from './recorder.mjs';

const assets = fileURLToPath(new URL('../../docs/assets/', import.meta.url));
const [, , gifOut = assets + 'conduit.gif'] = process.argv;
const url = process.env.CONDUIT_URL ?? 'http://localhost:4100/';

const b = await launch({ width: 1280, height: 800 });
const r = createRecorder(b, { x: 700, y: 640 });

async function pick(targetJs, caption) {
  await r.caption('Pick mode');
  let p = await r.centerOf(byText('요소 pick', { exact: false }));
  await r.moveTo(...p, 10); await r.click(400, 500);
  await r.caption(caption);
  p = await r.centerOf(targetJs, { maxDx: 90 });
  await r.moveTo(...p, 14); await r.frame(700);
  await r.click(1300, 1200);
  p = await r.centerOf(leafText('추천')); // the recommended candidate row
  await r.moveTo(...p, 8); await r.click(0, 1800);
}

try {
  await b.goto(url);
  await sleep(3500);
  await r.setup();
  await r.caption('RealWorld “Conduit” (React 18 + Redux) — only <DataflowVizProvider> added');
  await r.frame(2400);

  let p = await r.centerOf(byText('dataflow-viz'));
  await r.caption('Open the overlay');
  await r.moveTo(...p, 12); await r.click(700);

  await pick(`document.querySelectorAll('.article-preview h1')[0]`, 'Click an article title');
  await r.caption('→ GET /api/articles · articles[0].title');
  await r.moveTo(1230, 560, 8); await r.frame(3200);

  await pick(`document.querySelectorAll('.article-preview .author')[1]`, 'Click an author name');
  await r.caption('→ nested field: articles[1].author.username');
  await r.moveTo(1230, 560, 8); await r.frame(3800);
} finally { b.close(); }

const gif = encodeGif(r.frames);
writeFileSync(gifOut, gif);
console.log(`frames=${r.frames.length} gif=${(gif.length / 1024).toFixed(0)}KB → ${gifOut}`);
