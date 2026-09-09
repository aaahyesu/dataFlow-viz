/**
 * Capture axios-style XMLHttpRequest traffic into the shared HTTP call registry.
 * Many hosts use XHR by default; window.fetch instrumentation alone misses them.
 */

import { isNoiseHttpUrl, registerHttpCall } from '@dataflow-viz/core';

const XHR_FLAG = '__dataflowVizXhrPatched__';

type XhrMeta = {
  method: string;
  url: string;
};

const bodyToString = (body: Document | XMLHttpRequestBodyInit | null | undefined): string | undefined => {
  if (body == null) {
    return undefined;
  }
  if (typeof body === 'string') {
    return body;
  }
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return body.toString();
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return undefined;
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    return undefined;
  }
  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) {
    return undefined;
  }
  try {
    return String(body);
  } catch {
    return undefined;
  }
};

/** Patch XMLHttpRequest once. Safe to call many times. */
export const ensureXhrCapture = (): void => {
  if (typeof XMLHttpRequest === 'undefined') {
    return;
  }
  const proto = XMLHttpRequest.prototype as XMLHttpRequest & {
    [XHR_FLAG]?: boolean;
    __dataflowViz?: XhrMeta & { requestBody?: string };
  };
  if (proto[XHR_FLAG]) {
    return;
  }
  proto[XHR_FLAG] = true;

  const nativeOpen = proto.open;
  const nativeSend = proto.send;

  proto.open = function dataflowVizOpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    const href = typeof url === 'string' ? url : url.toString();
    (this as typeof proto).__dataflowViz = {
      method: (method || 'GET').toUpperCase(),
      url: href,
    };
    return nativeOpen.apply(this, [method, url, ...rest] as Parameters<typeof nativeOpen>);
  };

  proto.send = function dataflowVizSend(
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ) {
    const meta = (this as typeof proto).__dataflowViz;
    if (meta) {
      meta.requestBody = bodyToString(body ?? undefined);
      let reported = false;
      const onDone = () => {
        if (reported) {
          return;
        }
        if (this.readyState !== 4) {
          return;
        }
        reported = true;
        if (isNoiseHttpUrl(meta.url)) {
          return;
        }
        let responseBody: string | undefined;
        try {
          if (typeof this.responseText === 'string' && this.responseText.length > 0) {
            responseBody = this.responseText;
          } else if (typeof this.response === 'string' && this.response.length > 0) {
            responseBody = this.response;
          } else if (this.response != null && typeof this.response === 'object') {
            try {
              responseBody = JSON.stringify(this.response);
            } catch {
              responseBody = undefined;
            }
          }
        } catch {
          responseBody = undefined;
        }
        registerHttpCall({
          method: meta.method,
          url: meta.url,
          body: meta.requestBody,
          responseBody,
        });
      };
      this.addEventListener('load', onDone);
      this.addEventListener('error', onDone);
      this.addEventListener('abort', onDone);
      this.addEventListener('readystatechange', onDone);
    }
    return nativeSend.call(this, body);
  };
};
