# Local dogfood guide

`dataflow-viz` is a standalone pnpm workspace. Link packages into a host app for local dogfood — **do not** add this repo to the host Turbo/pnpm workspace.

## Do not: workspace include (Turbo)

Putting `../dataflow-viz/packages/*` in the **host** `pnpm-workspace.yaml` makes Turbo treat packages outside the repository root as workspace members and fails discovery:

```text
Workspace package resolves outside repository root
```

Avoid:

```yaml
# host pnpm-workspace.yaml — BAD with Turbo
packages:
  - 'packages/*'
  - '../dataflow-viz/packages/*'  # ❌
```

## Prefer: `link:` from a host package

Point dependencies at the local package folders (path relative to the host package that owns the Provider):

```json
{
  "devDependencies": {
    "@dataflow-viz/core": "link:../../../../dataflow-viz/packages/core",
    "@dataflow-viz/react": "link:../../../../dataflow-viz/packages/react",
    "@dataflow-viz/adapter-fetch": "link:../../../../dataflow-viz/packages/adapter-fetch",
    "@dataflow-viz/adapter-tanstack-query": "link:../../../../dataflow-viz/packages/adapter-tanstack-query"
  }
}
```

Adjust the relative path to match your monorepo layout (sibling of the host repo is typical).

## Wiring checklist

1. Build dataflow-viz (`pnpm build` in this repo)
2. Host provider package uses `link:` deps as above (not `workspace:*` for dataflow-viz)
3. Wrap the app with `DataflowVizProvider` + fetch / TanStack adapters  
   (**TanStack 호스트는 `tanstackAdapter({ queryClient })` 필수** — API value-trace용 QueryClient 등록)
4. Set `enabled` only in development (`enabled={isDev}`)
5. Next.js `transpilePackages` includes `@dataflow-viz/core`, `@dataflow-viz/react`, and any adapters you use

```tsx
import { DataflowVizProvider } from '@dataflow-viz/react';
import { fetchAdapter } from '@dataflow-viz/adapter-fetch';

export function RootProvider({ children }: { children: React.ReactNode }) {
  const isDev = process.env.NODE_ENV === 'development';

  return (
    <DataflowVizProvider
      enabled={isDev}
      adapters={[fetchAdapter()]}
    >
      {children}
    </DataflowVizProvider>
  );
}
```

## Run

```bash
cd /path/to/dataflow-viz
pnpm build

cd /path/to/host-app
pnpm install
# start your app's usual dev command
```

Open the app → bottom-right **dataflow-viz** overlay (`Ctrl+\`` toggles, `Alt+C` picks).

After changing dataflow-viz sources, rebuild this repo (or use its package watch scripts if configured) so `link:` consumers see updated `dist`.

## Cleanup before publish

- Remove `link:` deps from the host package
- Remove provider wrap / adapters from the host (or gate strictly behind DEV)
- Remove `@dataflow-viz/*` from Next `transpilePackages`
- Prefer published npm versions once packages are released

## Architecture

Design overview (packages, pick pipeline, matching): [ARCHITECTURE.md](./ARCHITECTURE.md)

Issues / fix directions (layout false positive, TanStack miss, Fiber(10), …): [TROUBLESHOOTING.md](./TROUBLESHOOTING.md)
