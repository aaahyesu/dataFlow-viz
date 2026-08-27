# dataflow-viz

Hybrid **React data-flow visualizer**: walk the real Fiber mount tree, show prop/Context edges, and overlay API/cache sources via pluggable adapters.

> Fiber inspection uses **unofficial React internals** (similar to React DevTools). Treat as a development-only tool.

## Packages

| Package | Role |
| --- | --- |
| `@dataflow-viz/core` | Graph model, `GraphStore`, extension protocol |
| `@dataflow-viz/react` | Fiber snapshotter, `DataflowVizProvider`, Dev Overlay |
| `@dataflow-viz/adapter-fetch` | Patches `window.fetch` → source nodes |
| `@dataflow-viz/adapter-tanstack-query` | Mirrors TanStack Query cache → source nodes |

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

## Sample dogfood

See [docs/DOGFOOD.md](./docs/DOGFOOD.md).

## License

MIT
