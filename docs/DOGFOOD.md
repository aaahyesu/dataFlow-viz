# Local dogfood guide

`dataflow-viz` is a standalone pnpm workspace. For local dogfood, link it into a host app workspace.

## Wiring example

1. Host `pnpm-workspace.yaml` includes `../dataflow-viz/packages/*`
2. A provider package depends on `@dataflow-viz/*` via `workspace:*`
3. Wrap the app with `DataflowVizProvider` + fetch / TanStack adapters in development
4. Next.js `transpilePackages` lists `@dataflow-viz/*`

## Run

```bash
cd /path/to/dataflow-viz
pnpm build

cd /path/to/host-app
pnpm install
# start your app's usual dev command
```

Open the app → bottom-right **dataflow-viz** overlay (`Ctrl+\`` toggles, `Alt+C` picks).

## Cleanup before publish

- Remove the workspace link from the host monorepo
- Remove `@dataflow-viz/*` deps and provider wrap from the host
- Remove `transpilePackages` entries from Next configs
