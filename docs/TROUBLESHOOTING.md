# Troubleshooting

pick / 값 추적에서 자주 나는 **이슈 → 원인 → 수정 방향**.  
설계 본문: [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## 1. 상품 카드 pick → GNB / `siteNo` / `serverRenderedNav`

### 증상

```text
데이터: SiteHeaderProvider
매칭 prop · serverRenderedNav.result[0].subCategories[5].siteNo = 2
```

긴 상품 제목·해시태그 UI를 클릭했는데 레이아웃/GNB 설정이 출처로 나옴.

### 원인

1. 호스트 API가 **TanStack Query**인데 값 추적이 **RTK cache만** 검색 → API miss  
2. fallback으로 App 루트 props(`serverRenderedNav`) / GNB context를 walk  
3. multi-field가 `프리미엄` + `siteNo=2` 같은 **짧은 조각**만으로 긴 needle을 주장

### 수정 방향

- `tanstackAdapter({ queryClient })`로 QueryClient를 `registerQueryClient` 등록  
- `collectApiCacheEntries` = RTK ∪ TanStack data walk (API 1순위)  
- `isSiteConfigFieldPath` / `isWeakSiteConfigDomMatch` + **coverage ≥ ~35%** 게이트  
- owner에서 `SiteHeader*` / `MyApp` / `*Provider` / `ContextProvider` 제외

### 확인

- [ ] Provider에 `tanstackAdapter`가 붙어 있는가  
- [ ] dataflow-viz `pnpm build` 후 호스트가 새 `dist`를 쓰는가  
- [ ] 기대 출력에 `catalog/search`(또는 해당 queryKey) API hop이 있는가  

### 관련 파일

- `packages/adapter-tanstack-query/src/index.ts`
- `packages/core/src/query-client-registry.ts`
- `packages/react/src/provenance/api-cache.ts`
- `packages/react/src/provenance/tanstack.ts`
- `packages/react/src/inspect/dom-value.ts`
- `packages/react/src/provenance/text-match.ts`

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

### 관련 파일

- `packages/react/src/provenance/tanstack.ts`
- `packages/react/src/provenance/api-cache.ts`

---

## 재현 체크리스트 (호스트 앱 검색 카드)

1. `/search`에서 상품 카드 본문(제목·태그 영역) Alt+C pick  
2. owner ≈ `ProductCard`  
3. API hop ≈ TanStack `catalog/search` + `result[N].title|descriptions|tags`  
4. Context hop ≈ `ProductDetailContext` / `dataDetail.*`  
5. GNB / `serverRenderedNav` / `siteNo` **없음**

설계 기대 출력 전문: [ARCHITECTURE.md §8](./ARCHITECTURE.md)
