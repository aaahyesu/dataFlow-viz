# dataflow-viz

**Click any value on screen → see which component renders it and which API response field it came from.**

A DEV-only overlay for React apps. It walks the live Fiber mount tree, follows props / Context / hook state, and matches the clicked text against API caches (fetch, TanStack Query, RTK Query) through pluggable adapters. It is not tied to any product domain.

![dataflow-viz demo: open the overlay, pick a list item, trace it to its API source](./docs/assets/demo.gif)

> Fiber inspection uses **unofficial React internals** (like React DevTools). Use it in development only; never ship it in a production bundle.

## What it does

- **Pick → provenance**: click a rendered value and get its chain: `API response field → state / Context → props → component`.
- **API-first matching**: shows the API (REST path or query key), its payload, and only the response paths whose values appear in the clicked text (`[0].title = "delectus aut autem"`).
- **Mount tree + sources**: browse the real component tree, filter noise, and see which fetch / query sources each component reads.
- **Share with backend**: copy the API, payload and response path in one click.

<details>
<summary>Result panel (static screenshot)</summary>

![Inspect panel: clicked value, API source, payload, response path, relay path](./docs/assets/inspect-result.png)

</details>

## Works on apps it has never seen

Below is the [RealWorld “Conduit”](https://github.com/khaledosman/react-redux-realworld-example-app) example app (React 18 + Redux Toolkit + superagent/XHR, MIT), running against the public RealWorld demo API. The app was not written for dataflow-viz; the only change is wrapping its root:

```diff
+ import '@dataflow-viz/adapter-fetch/install';
+ import { DataflowVizProvider } from '@dataflow-viz/react';
+ import { fetchAdapter } from '@dataflow-viz/adapter-fetch';
  …
  createRoot(document.getElementById('root')).render(
    <React.StrictMode>
+     <DataflowVizProvider enabled={process.env.NODE_ENV === 'development'} adapters={[fetchAdapter()]}>
        <Provider store={store}>
          <Router><App /></Router>
        </Provider>
+     </DataflowVizProvider>
    </React.StrictMode>
  );
```

![dataflow-viz on the RealWorld Conduit app: article title → GET /api/articles articles[0].title, author → articles[1].author.username](./docs/assets/conduit.gif)

There is no TanStack or RTK Query cache here, only plain Redux state. The clicked text is matched against the XHR responses captured by `adapter-fetch`:

| Clicked | API source | Response path |
| --- | --- | --- |
| Article title | `/api/articles` | `articles[0].title` |
| Author name | `/api/articles` | `articles[1].author.username` |
| Tag | `/api/articles` | `articles[0].tagList[1]` |
| Description | `/api/articles` | `articles[1].description` |

(Unrelated to dataflow-viz, the app's original API host and theme CDN no longer exist, so the recording uses `https://api.realworld.show/api` and the official RealWorld theme CSS. Setup steps are in [`scripts/demo-gif/record-conduit.mjs`](./scripts/demo-gif/record-conduit.mjs).)

## How it works

```mermaid
flowchart LR
  Click["Click DOM text"] --> Fiber["DOM → Fiber owner"]
  Fiber --> Match["Match text against<br/>props / Context / state"]
  Match --> Api["Match against API caches<br/>(fetch · TanStack · RTK)"]
  Api --> Panel["Inspect panel:<br/>API → relay → component"]
  Adapters["Adapters<br/>adapter-fetch · adapter-tanstack-query"] -. register sources .-> Api
```

Full design (Korean) with pick / matching flowcharts: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Try the demo

```bash
pnpm install
pnpm build
pnpm demo          # http://localhost:5177
```

Click **dataflow-viz** (bottom-right) → **⌖ 요소 pick** → click a todo item → choose `TodoList`.

## Usage

The packages are not published to npm yet. Build this repo and link the packages into your app (see [docs/DOGFOOD.md](./docs/DOGFOOD.md) for `link:` setup and Turbo/Next.js notes).

```tsx
import { DataflowVizProvider } from '@dataflow-viz/react';
import { fetchAdapter } from '@dataflow-viz/adapter-fetch';
import { tanstackAdapter } from '@dataflow-viz/adapter-tanstack-query';
import { queryClient } from './query-client';

export function App() {
  return (
    <DataflowVizProvider
      enabled={import.meta.env.DEV}
      adapters={[
        fetchAdapter(),
        tanstackAdapter({ queryClient }),
      ]}
    >
      <AppRoutes />
    </DataflowVizProvider>
  );
}
```

**Important:** apps using TanStack Query must pass `tanstackAdapter({ queryClient })` with the **same** `QueryClient` the app uses. Otherwise pick cannot walk API response data and falls back to layout Context / props.

### App-specific layout names (optional)

Pick never treats layout / site-config data as the source of product text. Out of the box it knows only generic names (`nav*`, `menu*`, `header*`, `footer*`, `breadcrumb*`, `layout*`, `siteConfig`). If your app's layout data or shell components use other names, pass them in:

```tsx
<DataflowVizProvider
  matching={{
    layoutFieldPatterns: [/^serverLayout/, /^siteId$/], // matched against the full path and each segment
    layoutComponentPatterns: [/^AppHeader/],             // never chosen as the pick owner
  }}
>
```

### Overlay controls

| Action | How |
| --- | --- |
| Toggle overlay | **Ctrl + `** or the bottom-right button |
| Pick an element | **Alt + C** or **⌖ 요소 pick** |
| Toggle full-size panel | **Alt + F** |
| Cancel pick / close | **Esc** |
| Views | `출처` (provenance) · `tree` · `sources` · `search`, plus `hide noise` and depth filters |

A bridge is exposed as `window.__DATAFLOW_VIZ__` and a `postMessage` channel `dataflow-viz` (reserved for a future browser extension).

### Manual mark (fallback)

```tsx
import { mark } from '@dataflow-viz/react';

const TrackedCard = mark(ProductCard, { name: 'ProductCard' });
```

## Packages

| Package | Role |
| --- | --- |
| `@dataflow-viz/core` | Graph model, `GraphStore`, extension protocol, QueryClient registry |
| `@dataflow-viz/react` | Fiber snapshotter, `DataflowVizProvider`, overlay, pick → provenance → inspect UI |
| `@dataflow-viz/adapter-fetch` | Patches `window.fetch` / XHR → source nodes + HTTP call registry |
| `@dataflow-viz/adapter-tanstack-query` | Mirrors TanStack Query → source nodes **and** registers the QueryClient for value-trace |

## Adapter contract

```ts
type DataflowAdapter = {
  id: string;
  start(api: {
    upsertSource: ...;
    removeSource: ...;
    linkComponentToSource: ...;
    unlinkComponentFromSource: ...;
    getSnapshot: ...;
  }): () => void;
};
```

## Graph model (runtime)

- **Nodes**: `component` | `source` | `context`
- **Edges**: `renders` | `prop` | `reads` | `provides`
- **Layers**: `runtime` (MVP) | `static` (schema reserved)

Props are **summarized** only (type / ref id / short preview). Use `redactKeys` to hide sensitive prop names.

## Docs

- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md): packages, pick pipeline, matching rules (mermaid)
- [docs/TROUBLESHOOTING.md](./docs/TROUBLESHOOTING.md): known false positives → cause → fix direction
- [docs/DOGFOOD.md](./docs/DOGFOOD.md): wiring into a local host app

Keep those docs in sync when behavior changes (see `.cursor/rules/architecture-docs.mdc`).

## Development

```bash
pnpm build
pnpm typecheck
```

Re-record the README demo after UI changes (needs Chrome; run `pnpm demo` in another terminal first):

```bash
pnpm demo:gif           # writes docs/assets/demo.gif + inspect-result.png
pnpm demo:gif:conduit   # writes docs/assets/conduit.gif (Conduit app on :4100, see script header)
```

## License

MIT
