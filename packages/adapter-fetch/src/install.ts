/**
 * Side-effect entry: patch HTTP capture as early as possible.
 *
 * Prefer as the first import in the host app entry or root Provider:
 *   import '@dataflow-viz/adapter-fetch/install';
 *
 * Axios default adapter uses XMLHttpRequest; this installs XHR capture before
 * Provider/`fetchAdapter` start so early requests are not missed.
 */
import { ensureXhrCapture } from './xhr';

ensureXhrCapture();
