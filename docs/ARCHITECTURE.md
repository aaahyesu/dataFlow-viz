# dataflow-viz 아키텍처

**Host-agnostic DEV-only 라이브러리.** React Fiber 마운트 트리를 읽고 **화면의 값**이 어떤 **prop / Context / API(cache)** 에서 왔는지 추적한다. 호스트 앱 등 특정 도메인 라벨·필드명에 의존하지 않는다.

> Fiber 접근은 React DevTools와 같이 **비공식 internals**에 의존한다. 프로덕션 번들에 넣지 말 것.
>
> 이 문서의 **mermaid 다이어그램**은 GitHub / Cursor Markdown 미리보기에서 렌더된다. 코드 변경 시 본 문서를 함께 갱신한다 (`.cursor/rules/architecture-docs.mdc`).

## 1. 목적 / 비목적

| 목적 | 비목적 |
| --- | --- |
| 클릭한 UI 텍스트 → 출처(API path, Context, props) 추적 | 프로덕션 런타임 모니터링 |
| 백엔드 공유용 API / payload / response path 복사 | 보안 감사·PII 스캐너 |
| Fiber + adapter로 런타임 그래프 구성 | React 공식 Public API 대체 |
| Context에 캐시된 값도 **원 API**까지 연결 | 정적 코드 분석기(번들 AST) |
| pluggable adapter로 fetch / TanStack 등 소스 주입 | 특정 호스트(앱) 전용 휴리스틱 |

## 2. 패키지 아키텍처

```mermaid
flowchart LR
  HostApp["Host app DEV"]
  ReactPkg["@dataflow-viz/react"]
  CorePkg["@dataflow-viz/core"]
  FetchAd["adapter-fetch"]
  TqAd["adapter-tanstack-query"]

  HostApp --> ReactPkg
  HostApp --> FetchAd
  HostApp --> TqAd
  ReactPkg --> CorePkg
  FetchAd --> CorePkg
  TqAd --> CorePkg
  FetchAd -->|"upsertSource"| CorePkg
  TqAd -->|"upsertSource + registerQueryClient"| CorePkg
```

| Package | 역할 |
| --- | --- |
| `@dataflow-viz/core` | 그래프 타입, `GraphStore`, protocol, **QueryClient registry** |
| `@dataflow-viz/react` | Fiber snapshot, Provider, Overlay, pick → provenance → inspect UI |
| `@dataflow-viz/adapter-fetch` | `window.fetch` patch → `source` 노드 |
| `@dataflow-viz/adapter-tanstack-query` | QueryClient 미러 → `source` 노드 + `registerQueryClient`로 value-trace data walk |

### `@dataflow-viz/react` 모듈 맵

```mermaid
flowchart TB
  Provider["provider/"]
  Overlay["overlay/"]
  Inspect["inspect/"]
  Provenance["provenance/"]
  Fiber["fiber/"]
  Flow["flow/"]

  Provider -->|"mount GraphStore + adapters"| Overlay
  Overlay -->|"DomPickPayload"| Inspect
  Inspect -->|"matchPropFromDomText"| Provenance
  Provenance -->|"resolve + valueTrace"| Inspect
  Overlay -->|"DOM to fiber"| Fiber
  Inspect -->|"ownerFiberId / registry"| Fiber
  Flow -->|"prop lineage UI"| Overlay
  Provenance -->|"RTK ∪ TanStack"| ApiCache["api-cache / tanstack / rtk"]
```

| 영역 | 경로 | 역할 |
| --- | --- | --- |
| fiber | `packages/react/src/fiber/` | Fiber walk/snapshot, DOM→fiber, id registry |
| inspect | `packages/react/src/inspect/` | DOM 텍스트 추출·매칭, ValueInspectPanel |
| provenance | `packages/react/src/provenance/` | prop/context/**API cache (RTK∪TQ query∪mutation)** resolve, `api-quality`, `state-relay`, valueTrace |
| overlay | `packages/react/src/overlay/` | ElementPicker, DataflowOverlay |
| provider | `packages/react/src/provider/` | GraphStore + adapters + bridge + overlay |
| flow | `packages/react/src/flow/` | inbound/outbound prop lineage UI |

## 3. 런타임 그래프 모델

타입 정의: [`packages/core/src/types.ts`](../packages/core/src/types.ts)

```mermaid
flowchart LR
  subgraph Nodes
    Comp["component"]
    Src["source"]
    Ctx["context"]
  end

  Comp -->|"renders"| Comp
  Comp -->|"prop path"| Comp
  Comp -->|"reads"| Src
  Ctx -->|"provides"| Comp
```

| 종류 | 의미 |
| --- | --- |
| `component` | Fiber 기반 UI 컴포넌트 (propsSummary만 보관) |
| `source` | query / mutation / fetch / store / custom |
| `context` | React Context displayName 기준 노드 |
| `renders` | 부모→자식 마운트 |
| `prop` | 부모→자식 prop 전달 (`path`, `PropKind`) |
| `reads` | 컴포넌트→source |
| `provides` | context→구독 컴포넌트 |

**Layer**

- `runtime` — 현재 MVP (실제 마운트 트리 + adapter 소스)
- `static` — 스키마만 예약 (미사용)

Props는 **요약만** 저장한다 (`typeLabel` / `refId` / 짧은 `preview`). 민감 키는 `redactKeys`로 가린다.

## 4. 요소 Pick → 출처 UI

단축키: overlay `Ctrl+\``, pick `Alt+C` (호스트/오버레이 설정에 따름).

```mermaid
sequenceDiagram
  participant User
  participant Overlay as DataflowOverlay
  participant Picker as ElementPicker
  participant Match as matchPropFromDomText
  participant Resolve as resolveDomMatch
  participant Panel as ValueInspectPanel

  User->>Overlay: Alt+C / pick
  Overlay->>Picker: active
  User->>Picker: click DOM
  Picker->>Overlay: DomPickPayload
  Overlay->>Panel: inspect mode
  Panel->>Match: domText + fiber
  Match-->>Panel: DomPropMatch
  Panel->>Resolve: match + snapshot
  Resolve-->>Panel: valueTrace hops
  Panel->>User: summary API + Via + File
```

### 파이프라인 단계

1. **ElementPicker** — DOM 클릭 → `inspectDomNode`로 fiber 후보, 추천 컴포넌트를 메뉴 상단 배치  
   [`overlay/ElementPicker.tsx`](../packages/react/src/overlay/ElementPicker.tsx)
2. **extractDomPickTarget** — visible text / tag / rect  
   [`inspect/dom-value.ts`](../packages/react/src/inspect/dom-value.ts)
3. **matchPropFromDomText** — **API cache (RTK∪TanStack) 1순위** → 렌더 컴포넌트 props → app-data context  
   같은 파일
4. **resolveDomMatch** — 매칭 결과를 API·Context 소스로 연결  
   [`provenance/resolve.ts`](../packages/react/src/provenance/resolve.ts)
5. **buildValueTrace** — hop 추적열 (api → state → context → transform → prop → render)  
   [`provenance/value-trace.ts`](../packages/react/src/provenance/value-trace.ts)
6. **ValueInspectPanel** — **요약**(클릭값 · Source · API endpoint/payload/path · Via) + **상세 접힘**(hop · 매칭 prop)  
   [`inspect/ValueInspectPanel.tsx`](../packages/react/src/inspect/ValueInspectPanel.tsx)

오케스트레이션: [`overlay/DataflowOverlay.tsx`](../packages/react/src/overlay/DataflowOverlay.tsx) 의 pick 핸들러가 fiber 등록·inspect 모드 전환을 담당한다.

### Pick 결과 UI (요약 우선)

```mermaid
flowchart TB
  source["Source 카드 · path + 복사"]
  summary["요약 카드"]
  detail["상세 접힘"]

  source --> name["컴포넌트명"]
  source --> path["file:line:col"]
  summary --> click["클릭한 값"]
  summary --> api["1. API endpoint + payload + response path"]
  summary --> via["2. Via 전달·가공 체인"]
  detail --> hops["hop 카드열"]
  detail --> match["매칭 prop"]
```

- **1순위:** API endpoint + payload + response path (불변)
- **2순위:** Via = state / context / props / transform / render를 ` → ` 한 줄로 (`buildViaChain`)
- Source: Fiber `_debugSource` 전체 경로 + 복사 (React DevTools 형식). 없으면 DEV source 안내
- Response path는 **클릭 DOM 텍스트에 등장한 leaf만** (컴포넌트 전체 덤프 아님, related 상한 8)
- 라벨·path는 런타임 hop만 — 호스트 필드명 하드코딩 없음

## 5. 텍스트 매칭 / provenance

구현: [`provenance/text-match.ts`](../packages/react/src/provenance/text-match.ts), [`inspect/dom-value.ts`](../packages/react/src/inspect/dom-value.ts), [`provenance/api-cache.ts`](../packages/react/src/provenance/api-cache.ts)

### API cache = RTK ∪ TanStack query ∪ TanStack mutation (동등)

```mermaid
flowchart LR
  Adapter["tanstackAdapter.start"] -->|"registerQueryClient"| Registry["core query-client-registry"]
  Fibers["Fiber walk"] -->|"findQueryClient"| Registry
  Registry --> CollectTQ["collectTanstackQueries"]
  Registry --> CollectMut["collectTanstackMutations"]
  Redux["Redux store"] --> CollectRtk["collectRtkQueries"]
  CollectTQ --> Unified["collectApiCacheEntries"]
  CollectMut --> Unified
  CollectRtk --> Unified
  Unified -->|"data walk"| Match["matchPropFromDomText"]
```

- `adapter-tanstack-query`는 그래프 `source` 노드 **와** QueryClient를 registry에 등록한다.
- react provenance는 registry(+ fiber discovery)에서 **query `state.data`** 와 **mutation `state.data`(success)** 를 RTK와 동일하게 walk한다.
- entry shape는 공유 (`RtkQueryEntry`: `endpointName`, `originalArgs`, `data`, `reducerPath: 'tanstack' | 'tanstack-mutation' | …`).

### 탐색 우선순위

```mermaid
flowchart TD
  Start["domText"] --> Api["1. API cache RTK ∪ TanStack"]
  Api -->|"strong hit matchKind: rtk"| Done["DomPropMatch"]
  Api -->|miss or weak| Props["2. selected + nearby render props"]
  Props -->|strong literal| Done
  Props -->|miss| Global["3. registered render fibers props"]
  Global -->|hit| Done
  Global -->|miss| ApiWeak["4. weaker API hit"]
  ApiWeak -->|hit| Done
  ApiWeak -->|miss| Ctx["5. app-data context only strict"]
  Ctx -->|hit| Done
  Ctx -->|miss| Fail["no match — never layout fallback"]
```

### 서브 규칙

```mermaid
flowchart LR
  Dom["DOM text"] --> Seg["split | / list segments"]
  Dom --> Join["array join reconstruct"]
  Dom --> Multi["multi-field across props + nested bags"]
  Dom --> Rich["rich composite: weaken date / small-int alone"]
  Seg --> Multi
  Multi --> Coverage["coverage ≥ ~35% of needle"]
  Multi --> SiteReject["reject site-config / layout paths"]
  Coverage --> Dedupe["value / path dedupe"]
  SiteReject --> Dedupe
  Rich --> ApiHop["API hop: cache re-search + relatedFields"]
  Join --> Score["score pick"]
  Dedupe --> Score
  ApiHop --> Score
```

| 규칙 | 설명 |
| --- | --- |
| API-first | 값 추적 **1순위는 API response path**. Context/Zustand는 2순위 |
| array join | `string[]` 를 `', '` 등으로 이어 붙인 UI 문자열 재구성 매칭 |
| UI segments | `\|` 로 이어진 행은 세그먼트 단위로 기여도 판정 |
| multi-field + coverage | leaf ≥2가 UI에 등장해도, 기여 문자열 합이 needle의 ~35% 미만이면 기각 (tiny id 오탐 차단) |
| site-config reject | `nav*` / `menu*` / `header*` / `footer*` / `breadcrumb*` / `layout*` / `siteConfig` segment 와 `matching.layoutFieldPatterns`(호스트 지정)는 rich product 텍스트에 매칭 금지 |
| pick owner | **가까운 렌더 컴포넌트**. `ContextProvider` / `*Provider` / `SiteHeader*` / `GlobalNav*` / `MyApp` / `Fiber(n)` / `matching.layoutComponentPatterns` 는 owner 제외 |
| host names | 호스트 고유 레이아웃 필드·컴포넌트 이름은 라이브러리에 하드코딩하지 않고 `<DataflowVizProvider matching={…}>` 로 받음 (`provenance/matching-config.ts`) |
| no Fiber/DOM walk | `Element` / `__reactFiber` / `pendingProps` 등 런타임 그래프는 출처 path로 쓰지 않음 |
| huge-array penalty | vocabulary성 거대 배열의 token-overlap으로 API path 승격 금지 (`isDictionaryLikeApiData` + `filterApiCacheDomHit`) |
| mutation cache | `useMutation` 결과도 query cache와 동등하게 `collectApiCacheEntries`에 포함 (성공 `state.data`) |
| state relay | prop 값이 조상 `useState` / context bag에 **reference·id**로 있으면 `state` hop (`collectBagRelayHits`) |
| path confidence | `exact` vs `estimated`. 공유 카드는 estimated 명시 |
| Context → API | leaf exact로 API cache를 찾으면 공유 카드에 API 표시 |

`matchKind`: `prop` | `context` | `rtk` (`rtk` = API cache hit, TanStack 포함)  
owner가 page shell이면 `ownerFiberId` / nearby로 실제 데이터 보유 컴포넌트로 넘어갈 수 있다.

## 6. 백엔드 공유 / 요약 카드

복사 텍스트 포맷 (`buildBackendShareText`) — **호스트 무관**, 추정 path를 확정처럼 쓰지 않음:

```text
API: <endpointName>

Payload:
{ ... }

Response path: <path>

Via: state · <path> → props.<name> → <ComponentName>
↳ <transform hint>   # 있을 때만

Component: <displayName>
File: <fullPath>:line:col
```

- path·value 기준 중복 제거
- `pathConfidence: estimated` 이면 `Response path (estimated — verify):`
- leaf 이름만 다르다고 mapper hop을 만들지 않음
- Context-only pick이어도 leaf exact로 API cache를 찾으면 **요약에 API**를 채움
- UI: **요약(Source → API endpoint/payload/path → Via)** 기본 노출, hop/매칭 prop은 **상세 접힘**
- Source 카드: Fiber `_debugSource` 전체 경로 `file:line:col` + 복사 (React DevTools 형식)
- Response path는 **클릭 DOM 텍스트에 등장하는 leaf만** (컴포넌트 전체 props/API 덤프 아님, related 상한 8)

## 7. 호스트 연동 요약

상세: [DOGFOOD.md](./DOGFOOD.md)

```mermaid
flowchart LR
  DataflowRepo["dataflow-viz repo"]
  Dist["packages/*/dist"]
  HostPkg["host provider package"]
  NextApp["Next.js app"]

  DataflowRepo -->|"pnpm build"| Dist
  HostPkg -->|"link: .../packages/*"| DataflowRepo
  NextApp -->|"transpilePackages"| HostPkg
  NextApp -->|"DataflowVizProvider enabled=DEV"| HostPkg
```

핵심:

- Turbo monorepo **호스트**의 `pnpm-workspace.yaml`에 `../dataflow-viz`를 넣지 말 것 (repo 밖 workspace → Discovery failed)
- 대신 호스트 패키지 dependency에 `link:../../../../dataflow-viz/packages/...`
- `enabled={isDev}` 로 DEV만 활성화
- **TanStack을 쓰는 호스트는 `tanstackAdapter({ queryClient })` 필수** — 없으면 API 1순위 walk가 비어 레이아웃 Context 등으로 새기 쉬움

## 8. Dogfood 예시 — 패키지 검색 카드 (호스트 앱)

호스트 전용 필드명을 라이브러리에 하드코딩하지 않는다. 아래는 **기대 출력 검증용** 예시.

```mermaid
flowchart TD
  api["POST /api/catalog/search"]
  tq["TanStack queryKey catalog/search"]
  provider["DetailProvider value=item"]
  ctx["ProductDetailContext.dataDetail"]
  card["ProductCard"]
  ui["title + descriptions + tags"]

  api --> tq --> provider --> ctx --> card --> ui
```

**기대 pick 결과**

```text
클릭 · ProductCard

API 응답 (1순위)
catalog/search · tanstack
payload: { …request body in queryKey… }
response:
  result[N].title
  result[N].descriptions
  result[N].tags

Context (2순위)
ProductDetailContext · dataDetail.{…}

화면 렌더
ProductCard
```

**나오면 안 되는 것:** `SiteHeaderProvider`, `layout.*`, `siteId`, `withRedux(MyApp)`.

### MO 검색 카드 — mutation + hook state (검증 예시)

```mermaid
flowchart TD
  api["POST /api/catalog/items"]
  mut["TanStack mutation cache state.data"]
  state["useState items"]
  card["ProductCard props.detail"]
  ui["getCardDisplayData → 출발|박일 등"]

  api --> mut --> state --> card --> ui
```

**기대 pick 결과**

```text
클릭 · ProductCard

API 응답 (1순위)
/api/catalog/items · tanstack mutation
payload: { …variables… }
response: result[N].{…}

상태 (2순위)
ListPage · state[N].items[…]

props · detail
```

**나오면 안 되는 것:** `getDepartureDictionary` 등 전역 departure dictionary RTK.

합쳐진 card div → multi-field / 단일 leaf(`h3`) 클릭 → 해당 leaf만.

관련 이슈·수정 방향: [TROUBLESHOOTING.md](./TROUBLESHOOTING.md)

## 9. 한계 / 로드맵

### 현재 한계

- Fiber unofficial → React 메이저 업그레이드 시 깨질 수 있음
- pick이 Page/Layout shell에 떨어지면 nearby·API cache fallback에 의존
- `adapter-fetch` 는 컴포넌트 상관관계 best-effort
- TanStack walk는 adapter registry 또는 QueryClientProvider fiber discovery 필요
- 포맷/조합 UI는 휴리스틱 매칭 → false positive/negative 가능
- 공유 카드에 args/response preview가 포함될 수 있음 → 민감정보 주의

### 로드맵 (방향)

- `static` layer (스키마/OpenAPI 보강)
- browser extension bridge UX (`window.__DATAFLOW_VIZ__` / postMessage)
- npm publish 후 호스트는 `link:` 대신 버전 의존으로 전환
- 매칭 confidence UI / 오탐 리포트

## 관련 문서

- [README.md](../README.md) — install / usage
- [DOGFOOD.md](./DOGFOOD.md) — 로컬 호스트 연동
- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) — 이슈 / 수정 방향
