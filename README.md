# dataflow-viz

Hybrid **React data-flow visualizer** (host-agnostic library): walk the real Fiber mount tree, show prop/Context edges, and overlay API/cache sources via pluggable adapters. Not tied to a specific product domain.

> Fiber inspection uses **unofficial React internals** (similar to React DevTools). Treat as a development-only tool.

## Packages

| Package | Role |
| --- | --- |
| `@dataflow-viz/core` | Graph model, `GraphStore`, extension protocol |
| `@dataflow-viz/react` | Fiber snapshotter, `DataflowVizProvider`, Dev Overlay |
| `@dataflow-viz/adapter-fetch` | Patches `window.fetch` → source nodes |
| `@dataflow-viz/adapter-tanstack-query` | Mirrors TanStack Query → source nodes **and** registers QueryClient for API value-trace |

## Install

```bash
pnpm add -D @dataflow-viz/core @dataflow-viz/react @dataflow-viz/adapter-fetch
# optional
pnpm add -D @dataflow-viz/adapter-tanstack-query
```

From this monorepo (local path / workspace):

```bash
pnpm install
pnpm build
```

## Usage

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

- Overlay: bottom-right panel. **Ctrl+`** toggles.
- Filters: `all` | `sources` | `props`, plus name search.
- Bridge: `window.__DATAFLOW_VIZ__` + `postMessage` channel `dataflow-viz` for a future browser extension.

### Manual mark (fallback)

```tsx
import { mark } from '@dataflow-viz/react';

const TrackedCard = mark(HotelCard, { name: 'HotelCard' });
```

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

## Development

```bash
pnpm build
pnpm typecheck
```

## Architecture

Full design (Korean) with **mermaid** package / pick / matching flowcharts:

→ [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)

Pick / matching issues and fix directions:

→ [docs/TROUBLESHOOTING.md](./docs/TROUBLESHOOTING.md)

Keep those docs in sync when behavior changes (see `.cursor/rules/architecture-docs.mdc`).

## Sample dogfood

Local host wiring (`link:`, Turbo constraints): [docs/DOGFOOD.md](./docs/DOGFOOD.md).

**Important:** hosts using TanStack Query must pass `tanstackAdapter({ queryClient })` so pick can walk response `data` (API-first). Without it, value-trace falls through to layout Context/GNB false positives.

## License

MIT
