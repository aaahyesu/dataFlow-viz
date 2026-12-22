# Troubleshooting

pick / 값 추적에서 자주 나는 **이슈 → 원인 → 수정 방향**.  
설계 본문: [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## 1. 상품 카드 pick → 레이아웃 / site-config (`layout.*` / `siteId`)

### 증상

```text
데이터: SiteHeaderProvider
매칭 prop · layout.navItems[5].siteId = 2
```

긴 상품 제목·해시태그 UI를 클릭했는데 레이아웃/내비게이션 설정이 출처로 나옴.

### 원인

1. 호스트 API가 **TanStack Query**인데 값 추적이 **RTK cache만** 검색 → API miss  
2. fallback으로 App 루트 props(`layout`) / 헤더 context를 walk  
3. multi-field가 짧은 라벨 + `siteId=2` 같은 **짧은 조각**만으로 긴 needle을 주장

### 수정 방향

- `tanstackAdapter({ queryClient })`로 QueryClient를 `registerQueryClient` 등록  
- `collectApiCacheEntries` = RTK ∪ TanStack data walk (API 1순위)  
- `isSiteConfigFieldPath` / `isWeakSiteConfigDomMatch` + **coverage ≥ ~35%** 게이트  
- owner에서 `SiteHeader*` / `GlobalNav*` / `MyApp` / `*Provider` / `ContextProvider` 제외
- 라이브러리 기본 규칙은 **일반 레이아웃 어휘만** 가진다: `nav` / `menu` / `header` / `footer` / `breadcrumb` / `layout` / `siteConfig` 로 시작하는 path segment, `nav·header·menu…Category`.  
  호스트 고유 필드·컴포넌트 이름은 라이브러리에 넣지 않고 Provider 설정으로 받는다:

```tsx
<DataflowVizProvider
  matching={{
    layoutFieldPatterns: [/^serverLayout/, /^siteId$/],   // 호스트 레이아웃 데이터 path / segment
    layoutComponentPatterns: [/^AppHeader/],               // 호스트 레이아웃 셸 컴포넌트
  }}
>
```

### 확인

- [ ] Provider에 `tanstackAdapter`가 붙어 있는가  
- [ ] dataflow-viz `pnpm build` 후 호스트가 새 `dist`를 쓰는가  
- [ ] 기대 출력에 `catalog/search`(또는 해당 queryKey) API hop이 있는가  
- [ ] 레이아웃 데이터 이름이 기본 어휘와 다르면 `matching.layoutFieldPatterns` / `layoutComponentPatterns`를 넘겼는가

### 관련 파일

- `packages/adapter-tanstack-query/src/index.ts`
- `packages/core/src/query-client-registry.ts`
- `packages/react/src/provenance/api-cache.ts`
- `packages/react/src/provenance/tanstack.ts`
- `packages/react/src/inspect/dom-value.ts`
- `packages/react/src/provenance/text-match.ts`
- `packages/react/src/provenance/matching-config.ts`

---

## 2. owner가 `Fiber(10)` / Context Provider

### 증상

```text
<div> · CommonSearchResult → 데이터: Fiber(10)
```

또는 `DetailProvider` / 익명 Provider가 데이터 owner로 표시됨.

### 원인

`ContextProvider`(tag 10)를 nearby fiber 후보에 포함했고, `value.*` bag이 텍스트와 부분 일치하면 pick owner로 승격됨.

### 수정 방향

- `collectNearbyFibers` / `collectInspectCandidates`에서 `ContextProvider` 스킵  
- `pickFiberIdForDomText`: `*Provider` + `value.*` 감점  
- `getDisplayName`이 `Fiber(n)`이면 `shouldIncludeFiber` false  

### 확인

- [ ] owner가 실제 렌더 컴포넌트(카드/아이템)인가  
- [ ] Provider는 출처 hop(Context)에만 나오고 클릭 owner가 아닌가  

### 관련 파일

- `packages/react/src/inspect/dom-value.ts`
- `packages/react/src/fiber/from-dom.ts`
- `packages/react/src/fiber/find-roots.ts`

---

## 3. TanStack API인데 Context만 나오고 API hop 없음

### 증상

값 추적에 Context/props만 있고 상단 공유 카드의 API/payload가 비어 있음.  
도메인에서는 이미 `useQuery` / `useCatalogSearchQuery`로 데이터를 가져옴.

### 원인

- `adapter-tanstack-query`가 **source 노드만** 올리고 response `data` walk를 안 하던 시절의 동작  
- 또는 호스트가 `tanstackAdapter`를 안 붙임 / 다른 QueryClient 인스턴스  

### 수정 방향

- adapter `start`에서 `registerQueryClient(queryClient)`  
- react `collectAllTanstackCaches` → `matchInApiCaches` / `resolveDomMatch`  
- dogfood: `RootProvider`처럼 **같은** `queryClient`를 Provider + adapter에 전달  

### 확인

- [ ] overlay Sources에 `package/…` 등 TQ label이 보이는가  
- [ ] pick 후 API hop label에 `· tanstack` 또는 queryKey 요약이 있는가  

### 관련 파일

- `packages/adapter-tanstack-query/src/index.ts`
- `packages/react/src/provenance/api-cache.ts`
- `packages/react/src/provenance/resolve.ts`
- 호스트: `host-app/src/providers/RootProvider.tsx` (dogfood)

---

## 4. 합쳐진 DOM 텍스트 (제목 + 설명 + tags / 출발|박일)

### 증상

카드 바깥 `div`를 클릭하면 title·description·hashtag가 한 문자열로 잡힘.  
또는 `인천 출발|3박5일`인데 **night/days만** 나오고 `regions`(인천)이 빠짐.  
가짜 `format (date/locale)` mapper가 붙기도 함.

### 원인

1. 형제 leaf가 한 부모 DOM에 합쳐져 렌더됨  
2. multi-field가 **object만** peek하고 `string[]`(`regions`) / `object[]`(`dates`)를 안 모음 → 중첩 `dates[0]`의 숫자만 매칭  
3. leaf `3` ⊂ 화면 문자열이면 compose UI를 date format으로 오인  

### 수정 방향

- `collectSiblingFieldHits`: primitive 배열 + object 배열 peek  
- parent multi-field(related 더 많음)를 nested subset보다 우선  
- compose UI(`|`, `N박M일`, multi related)에서는 format mapper 금지  
- 단일 leaf 클릭(`h3` 등)이면 exact literal 우선  

### 확인

- [ ] `인천 출발|3박5일` → `regions[0]` + `dates[0].night` + `dates[0].days`  
- [ ] format (date/locale) hop 없음  
- [ ] 제목만 클릭 → 해당 leaf 하나  

### 관련 파일

- `packages/react/src/provenance/text-match.ts` (`collectSiblingFieldHits`, `matchMultiFieldInRecord`)
- `packages/react/src/provenance/value-trace.ts` (format hop gate)
- `packages/react/src/inspect/dom-value.ts`

---

## 5. `__reactFiber$…` / `pendingProps` 가 매칭 path로 나옴

### 증상

```text
prop · pick · __reactFiber$…
```

### 원인

props walk가 DOM Element / Fiber 그래프를 앱 데이터처럼 탐색.

### 수정 방향

- `isOpaqueRuntimeKey` / `isOpaqueRuntimeValue`로 walk 차단  
- overlay pick payload(`pick`, `element`, `domTarget`) 제외  

### 확인

- [ ] 매칭 path에 `__react` / `pendingProps` / `_debugOwner`가 없는가  

### 관련 파일

- `packages/react/src/provenance/text-match.ts`
- `packages/react/src/inspect/dom-value.ts`

---

## 6. pick 멈춤 / 전역 RTK walk로 클릭이 느림

### 증상

요소 클릭 직후 UI가 수 초 hang.

### 원인

pick 단계에서 전역 store/fiber를 과도하게 walk.

### 수정 방향

- pick-time는 `matchDomTextOnFiberProps`만 (근처 fiber props)  
- 전역 API cache / registered fiber 확장은 **inspect resolve** 단계로 유지하되 상한 유지  

### 관련 파일

- `packages/react/src/overlay/ElementPicker.tsx`
- `packages/react/src/inspect/dom-value.ts`

---

## 7. 전역 dictionary RTK가 상품 카드 pick을 가로챔

### 증상

MO 검색 카드(`ProductCard`) pick 시 실제 데이터는 `CatalogItems` mutation + `items` state인데,  
`getDepartureDictionary`(출발지 사전) 같은 **앱 전역 RTK**가 API hop으로 나옴.

### 원인

1. departure dictionary는 수십~수백 개의 짧은 문자열 배열 → `isDictionaryLikeApiData`  
2. 화면의 `인천` 등 토큰이 dictionary entry와 token-overlap  
3. mutation cache가 walk 대상에 없거나, prop `detail`이 조상 state에서만 reference로 연결됨

### 수정 방향

- `collectTanstackMutations` → `collectApiCacheEntries` (mutation `state.data` walk)  
- `isWeakDictionaryDomMatch` / `filterApiCacheDomHit` — rich compose UI + weak overlap 기각  
- `collectBagRelayHits` — prop 객체가 조상 `useState` / context bag에 reference로 있으면 `state` hop  
- `matchValueToRtkQueries` — dictionary cache는 **exact reference** 일치만 허용

### 확인

- [ ] MO 카드 pick → API hop이 mutation endpoint(또는 해당 queryKey)인가  
- [ ] `getDepartureDictionary` / departure dictionary가 API hop으로 나오지 않는가  
- [ ] `state` hop에 `items` 또는 조상 hook state path가 보이는가  

### 관련 파일

- `packages/react/src/provenance/api-quality.ts`
- `packages/react/src/provenance/tanstack.ts`
- `packages/react/src/provenance/state-relay.ts`
- `packages/react/src/provenance/resolve.ts`

---

## 8. mutation API인데 query cache만 검색됨

### 증상

`useMutation` + `setState` 패턴인데 API hop이 비어 있거나 Context/props만 표시됨.

### 원인

- TanStack **mutation cache**(`getMutationCache().getAll()`)를 walk하지 않음  
- mutation 성공 후 `state.data`만 row-level API로 취급해야 함

### 수정 방향

- `collectTanstackMutations` — `reducerPath: 'tanstack-mutation'`, `originalArgs: variables`  
- `rankApiCacheEntry` — mutation hit에 소폭 가산 (query 대비 row-level 데이터 우선)

### 확인

- [ ] mutation 성공 후 pick → API hop label에 `· tanstack mutation`  
- [ ] payload에 mutation `variables`가 표시되는가  
- [ ] `mutationKey`/`meta` 없이도 fetch path(예: `/api/catalog/...`)로 보이는가 (`fetchAdapter` 장착만)

### 참고

- **호스트 도메인 수정 불필요.** 범용 라이브러리는 `mutationKey`/`meta.endpointName`에 의존하지 않는다.
- `adapter-fetch`가 완료된 fetch의 method/url/body/response를 registry에 남기고,  
  `findHttpCallForMutation(variables, { data })`가 body 또는 response deep-equal로 path를 붙인다.
- 표시 우선순위: **HTTP path** → (있으면) meta → mutationKey → `mutation_N`
- `mutation_N`만 보이면: fetchAdapter 미장착, retain 창(60s) 밖, 또는 body/response 상관 실패. 

### 관련 파일

- `packages/react/src/provenance/tanstack.ts`
- `packages/react/src/provenance/api-cache.ts`

---

## 9. 컴포넌트 파일 경로가 안 나옴

### 증상

Source 카드에 경로가 비어 있거나, React DevTools에는 `FeaturePanel/index.tsx:54`가 보이는데 우리 툴만 못 찾음.

### 원인

호스트 앱은 **React 19**. React 19에서 Fiber `_debugSource`가 **제거**됐고, DevTools는 `_debugStack`(Error) / 컴포넌트 함수 스택 프레임으로 경로를 구한다.  
구버전처럼 `_debugSource`만 읽으면 항상 miss.

### 수정 방향

- `resolveFiberSourceLocation`: `_debugSource`(legacy) → `_debugStack` 파싱 → 컴포넌트 함수 프레임 캡처
- Source 카드 복사 형식은 DevTools와 동일 (`file:line:col`)

### 확인

- [ ] React 19 DEV에서 FeaturePanel pick → Source에 `…/FeaturePanel/index.tsx:54:…`
- [ ] 복사 버튼으로 경로 클립보드 복사

### 관련 파일

- `packages/react/src/fiber/resolve-source.ts`
- `packages/react/src/inspect/ValueInspectPanel.tsx`

---

## 10. 상품 제목 pick인데 night/days(박·일)가 related로 붙음

### 증상

제목 전체(`title` 등과 exact 일치)를 클릭했는데 Response path에 `date.night=3`, `date.days=5`가 같이 나옴.

### 원인

호스트 앱 필드명 하드코딩이 아님.  
제목 문자열 안의 `3박5일` 숫자 토큰이, 같은 API 객체의 작은 정수 leaf(`night`/`days`)와 **sibling multi-field**로 묶임.  
또한 related 개수가 많은 multi-field가 exact leaf보다 우선되던 비교 버그가 있었음.

### 수정 방향

- `pruneRedundantNumericRelated` — exact(거의 전체) 문자열 leaf가 있으면 그 안의 작은 숫자는 related에서 제거  
- exact/literal leaf(`score ≥ 1000`)가 multi-field보다 우선  
- Via에서 React hook `deps` / Next page tree path 차단

### 확인

- [ ] 제목만 클릭 → `result.title`(또는 해당 문자열 leaf)만  
- [ ] `night`/`days`는 `|` 로 합쳐진 박·일 UI를 찍을 때만  

### 관련 파일

- `packages/react/src/provenance/text-match.ts`
- `packages/react/src/provenance/state-relay.ts`

---

## 11. Source 카드가 `deps/react_jsx-dev-runtime.js:…`를 가리킴 (Vite)

### 증상

`examples/demo-app`(Vite dev)에서 `TodoList` pick → Source가 `deps/react_jsx-dev-runtime.js:244:30`.

### 원인

Vite는 React를 `http://localhost:…/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=…`로 서빙한다.  
`_debugStack` 첫 프레임은 이 파일의 `jsxDEV`이고, 기존 필터는 `node_modules/(react|react-dom|scheduler)/`만 걸러서 통과됨.

### 수정 방향

- `isRuntimeFramePath`: `node_modules`, `.vite`, `deps/`, `react_jsx-(dev-)runtime`, `react-dom`, `react.development|production`, `scheduler` 프레임 skip
- **정규화 전 raw 경로**로 검사 (anchor 슬라이스가 `node_modules/.vite` 접두사를 잘라내기 때문)
- `normalizeStackPath`에서 dev-server origin(`http://host:port`) 제거 → `src/App.tsx`

### 한계

브라우저 `Error.stack`에는 source map이 적용되지 않아서 줄 번호는 **Vite 변환 후** 기준이다 (`src/App.tsx:76:21` ↔ 원본 45행).  
가리키는 곳은 DevTools와 같은 element 생성 위치(`<TodoList …/>`를 렌더하는 `TodoPanel`)다.

### 확인

- [ ] demo-app pick → `TodoList` → Source가 `src/App.tsx:…`

### 관련 파일

- `packages/react/src/fiber/resolve-source.ts`

---

## 12. 평범한 문자열인데 `↳ format (date/locale)` hop이 생김

### 증상

demo-app 할 일 `<li>`(`○ delectus aut autem`) pick → 전달 · 가공 경로에 `format (date/locale)`.

### 원인

화면 텍스트에 아이콘 sibling text(`○`)가 붙어 raw leaf(`title`)와 정확히 같지 않고, `screen.includes(rawStr)`만으로 format으로 판정했다.

### 수정 방향

- 포함(containment) 기반 format 판정은 **숫자/날짜형 raw**(`/^[\d\s.,:+\-/]+$/`)일 때만
- 일반 문자열이 화면에 그대로 있으면 같은 값 + 주변 텍스트로 보고 mapper hop 없음
- 날짜 key(`YYYYMMDD`) 매칭 경로는 그대로

### 확인

- [ ] 할 일 제목 pick → transform hop 없음
- [ ] 날짜 raw(`20240102`) → `2024.01.02` 화면이면 format hop 유지

### 관련 파일

- `packages/react/src/provenance/value-trace.ts` (`buildValueTrace` format gate)

---

## 13. 닫힌 상태 FAB 두 개가 겹쳐서 하나만 보임

### 증상

overlay 닫힘 → `⌖ 요소 pick`과 `dataflow-viz` 버튼이 같은 위치(right 16 / bottom 16)에 겹침.

### 원인

wrapper가 `position: fixed` + flex인데, 각 버튼 `fabStyle`에도 `position: fixed; right: 16; bottom: 16`이 남아 flex 배치를 무시했다.

### 수정 방향

- `fabStyle`에서 위치 속성 제거, 위치는 closed-state wrapper만 담당

### 관련 파일

- `packages/react/src/overlay/DataflowOverlay.tsx`

---

## 재현 체크리스트 (호스트 앱 검색 카드)

1. `/search`에서 상품 카드 본문(제목·태그 영역) Alt+C pick  
2. owner ≈ `ProductCard`  
3. API hop ≈ TanStack `catalog/search` + `result[N].title|descriptions|tags`  
4. Context hop ≈ `ProductDetailContext` / `dataDetail.*`  
5. 헤더 / `layout.*` / `siteId` **없음**

설계 기대 출력 전문: [ARCHITECTURE.md §8](./ARCHITECTURE.md)
