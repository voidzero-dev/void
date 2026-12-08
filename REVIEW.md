# Review Guide: Build-Time Route Prerendering & Remote Browser Run

Use this specification to review the branch against its intended behavior, public contracts, security boundaries, and invariants — independently of how the code is structured internally.

---

## 1. Goal

1. **Build-time route prerendering**: Allow any Void `GET` route file (generated OG images, favicons, RSS feeds, sitemaps, `llms.txt`, static JSON indexes, etc.) to opt into prebuilding concrete URLs at `vp build` / `void deploy` time and serving those prebuilt responses as static assets at runtime.
2. **Production-accurate Browser Run prerendering**: Run build/deploy Browser Run renders (for both prerendered routes and prerendered pages) against remote Cloudflare Browser Run by default so fonts, emoji, and rendering match production, with cross-build caching and adaptive rate-limit handling.

---

## 2. Public API & Configuration

### Route exports

```tsx
// routes/og/[slug].tsx
import { defineHandler } from 'void';
import { OgImageResponse } from 'void/image';
import type { RouteParams } from 'void/routes';

export const prerender = true;

export function getPrerenderPaths(): Array<RouteParams<'/og/[slug]'>> {
  return [{ slug: 'hello' }, { slug: 'caching' }];
}

export const GET = defineHandler((c) => {
  /* ... */
});
```

- **Static route** (no dynamic segments): needs only `export const prerender = true` alongside `GET`.
- **Dynamic or catch-all route**: needs both `export const prerender = true` and `getPrerenderPaths()` returning param objects matching the route's parameters.
- **`RouteParams<P>`** (exported from `void/routes`): maps any valid route pattern (`routes/`, `pages/`, or WebSocket routes) to its parameter record (`{ [param]: string }`, or an empty record `Record<string, never>` when the route has no named parameters or only an unnamed `[...]` catch-all). Rejects invalid patterns at compile time.

### Browser Run remote configuration

- `void.config.ts`: `browser?: { remote?: 'always' | 'build' | 'deploy' | 'never' }` (default: `'build'`).
- Environment override: `VOID_BROWSER_REMOTE=always|build|deploy|never` (takes precedence over `void.config.ts`, which takes precedence over legacy `cloudflare.browser.remote` boolean).
- Cache bypass: `VOID_PRERENDER_CACHE=0` (or `false` / `off`) disables reading and writing the cross-build Browser Run disk cache.

| `browser.remote`    | `vp dev` | `vp build` & `vp preview`                                    | `void deploy`                                  |
| ------------------- | -------- | ------------------------------------------------------------ | ---------------------------------------------- |
| `'always'`          | Remote   | Remote                                                       | Remote                                         |
| `'build'` (default) | Local    | Remote (falls back to local Chromium w/ warning if unlinked) | Remote                                         |
| `'deploy'`          | Local    | Local                                                        | Remote                                         |
| `'never'`           | Local    | Local                                                        | Local (escape hatch for Free plans or offline) |

---

## 3. Scope & Non-Goals

### In scope

- Route prerendering exports, build warnings, type generation (`RouteParams<P>`), build-time rendering, asset emission, and runtime serving for native Void apps.
- Every build and deploy target/path: standalone `vp build` + `vp preview`, direct Cloudflare deploys (`void deploy --platform cloudflare`, both Worker apps and pure static Pages apps), managed Void deploys (`void deploy`), and non-Cloudflare targets (Node, Bun, Deno).
- Remote Browser Run support for prerendering (and `browser.remote: "always"` in `vp dev`), cross-build disk cache with remote-asset revalidation, and adaptive rate-limit throttling.
- Playground examples (`playground/prerender`), unit/integration tests, and user-facing documentation.

### Explicitly out of scope

- **Image optimization**: Must not touch or introduce `Image`, `getImageProps`, `/_void/image`, or a top-level `image` config key in `void.config.ts` (owned by a parallel branch). However, prerendered route output should stay content-addressed so a future image optimizer can key off the digest, and cache-TTL defaults should stay cleanly decoupled from `void.config.ts`.
- **Class A / external framework adapters** (TanStack Start, SvelteKit, Astro, Nuxt, React Router, Analog, etc.): Must remain untouched.

---

## 4. Behavioral Requirements

### 4.1 Opt-in, scanning & warnings

- `export const prerender = true` is **always required** on routes (unlike `output: "static"` pages, exporting `getPrerenderPaths()` alone does not opt a route in).
- `prerender` must be read statically as a literal boolean without executing user route code.
- Misconfigurations must emit clear, deduplicated build warnings and skip prerendering for that route:
  - Non-literal or re-exported `prerender` (e.g. `export const prerender = isProd` or `export { prerender } from '...'`).
  - `prerender = true` on a route with no `GET` export.
  - `prerender = true` on a dynamic/catch-all route with no `getPrerenderPaths()` export.
  - `getPrerenderPaths()` exported without `export const prerender = true`.
- `.dev` routes are excluded from production builds and must never be prerendered.

### 4.2 Output modes & targets

- Works identically in both `output: "server"` and `output: "static"` — flagged `GET` routes always produce build-time static assets (never silently downgraded to deploy-time ISR cache warming, and unaffected by `/api/*` exclusions).
- `routing.trailingSlash` must **not** rewrite prerendered route URLs (e.g. `/favicon.png` or `/feed.xml` must never gain a trailing `/`).
- Must not pollute deploy-time edge-cache warming lists with build-time prerendered route URLs.
- Works on Cloudflare Workers (production, `vp preview`, direct deploy, managed deploy) and on Node, Bun, and Deno targets.

### 4.3 Build-time rendering, validation & artifacts

- **Strict `200` requirement**: Any status other than `200` (including `301`/`302` redirects, `404`, `500`) for a listed route URL must fail the build with the failing path and reason.
- **No cookies**: A response containing `Set-Cookie` must fail the build so session/CSRF cookies are never baked into static assets.
- **Full body consumption**: Response bodies must be fully read before writing so lazy/streaming renderers (like `ImageResponse`) execute and surface any render errors at build time.
- **Binary fidelity**: Arbitrary binary and text payloads (`image/png`, `application/rss+xml`, `application/xml`, `text/plain`, `application/json`, etc.) must be preserved byte-for-byte.
- **Header replay**: Preserve all response headers (including multi-value headers and custom headers like `Cache-Control`, `Content-Type`, `X-*`) except volatile/transport headers (`set-cookie`, `content-length`, `content-encoding`, `transfer-encoding`, `date`).
- **Safe, collision-free storage**: Output filenames must not collide for nested paths (e.g. `/a` and `/a/b`), must not be vulnerable to path traversal from `getPrerenderPaths()`, and must handle spaces and non-ASCII slugs identically at build time and request time.
- **No stale artifacts**: Prior prerendered route artifacts must be cleaned before each write so removed routes or slugs are never served by a subsequent build.
- **Cloudflare limits**: Warn if prerendered output exceeds Cloudflare's Workers Free asset count limit (20,000 files) or per-asset size limit (25 MiB).

### 4.4 Runtime serving semantics

- **`vp dev`**: Never serves prerendered route artifacts — handlers always run live on every request.
- **Production & `vp preview`**:
  - Listed path on `GET`: serves the prebuilt bytes and recorded headers directly from static assets without executing the route handler.
  - Listed path on `HEAD`: returns `200` with the recorded headers and an empty body (canceling/not leaking the asset stream).
  - Query strings on a listed path (e.g. `/og/hello?v=2` or `?utm_source=twitter`): ignored — matches by pathname and serves the prebuilt file.
  - Unlisted dynamic path (e.g. `/og/on-demand`): falls through cleanly to the live `GET` handler without paying an unnecessary asset fetch for missing files.
  - Missing/invalid dynamic path (e.g. `/og/missing`): falls through to the live `GET` handler (e.g. returning `404`).
  - Other HTTP methods in the same file (e.g. `POST` alongside prerendered `GET` in `routes/api/posts.json.ts`): always execute live.
  - Route middleware, authentication middleware, and edge rules must still apply to prerendered route requests just as they do for live handlers.
  - During build-time prerendering itself, the runtime lookup must be bypassed so rebuilds always execute the route handler rather than re-reading an earlier build's artifact.

### 4.5 Remote Browser Run & authentication

- Applies to both prerendered routes and prerendered pages when the built app declares a Browser Run binding.
- **Direct Cloudflare path**: Calls Cloudflare's Browser Run REST API using the user's Cloudflare session/token (`cf` OAuth or `CLOUDFLARE_API_TOKEN`). Clear, actionable error on `401` / `403` naming the required permission (`Account → Browser Rendering: Edit`) and the `VOID_BROWSER_REMOTE=never` local fallback.
- **Managed Void platform path**: Calls the Void platform proxy's Browser Run endpoint using a project-scoped prerender/session token, enforcing the platform's existing quota, rate-limit, capability, and usage metering checks. Clear error if the connected platform predates the endpoint.
- **Browser Sessions (Puppeteer/Playwright) in remote mode**: Fail clearly (`501`) explaining that sessions are unavailable during remote prerendering and how to switch to local Chromium if needed.
- **Standalone `vp build`**: Uses remote Browser Run when connected and authenticated; falls back gracefully to local Chromium with a warning when unlinked/unauthenticated.
- **`browser.remote: "always"` in `vp dev`**: Routes Browser Run calls remotely without flipping unrelated bindings (D1, KV, R2, AI) to remote mode.

### 4.6 Cross-build disk cache & remote asset validation

- Shared across both remote and local Browser Run renders (keyed separately per backend so local and remote outputs do not cross-contaminate).
- Keyed by canonical payload hash so equivalent inputs hit across builds even when object key order varies.
- **No external URLs**: Instant disk hit with zero network requests.
- **External `http(s)://` URLs referenced in rendered HTML/CSS/tags** (e.g. Google Fonts, remote logos):
  1. Still fresh by recorded `Cache-Control` (`immutable`, `s-maxage`, or `max-age`, excluding `no-store`/`no-cache`/`private`) → cache hit with zero network requests.
  2. Has a recorded validator (`ETag` or `Last-Modified`) → at most **one deduplicated `HEAD` request per unique URL per build**; matching validator → cache hit (refreshing metadata); changed validator → cache miss and re-render.
  3. No validator or `HEAD` failed → reuse while younger than the remote cache TTL floor (default 4 hours), otherwise cache miss.

### 4.7 Adaptive concurrency & rate-limit handling

- Local Chromium renders run with bounded concurrency (`4`); remote Browser Run starts higher (`12`).
- On transient `429` rate limits:
  - Automatically drops concurrency to `1` for the remainder of the run so Workers Free accounts don't burst into repeated `429`s.
  - Serializes retries, honors `retryAt` / `Retry-After` headers with bounded retries, and logs an actionable hint mentioning `VOID_BROWSER_REMOTE=never` / `browser.remote: "never"`.
- On monthly/daily quota exhaustion (`429`): fails immediately without wasting time retrying.

---

## 5. Hard Invariants & Security Checks

Reviewers should specifically verify these invariants:

1. **Zero overhead when unused**: An app with no flagged prerendered routes must produce byte-identical compiled route code, start no prerender runner in `output: "server"`, write no prerendered route manifest/directory, and make no Browser Run auth or entitlement calls.
2. **Workers Free compatibility by default**: Native Cloudflare deploys must remain Workers Free-compatible with no new paid bindings or entitlement probes emitted unless the app uses a paid feature.
3. **Credential isolation**:
   - Arbitrary Vite plugins running inside `vp build` during `void deploy` (both direct Cloudflare and managed Void) must never receive Cloudflare or Void credentials — deploy prerendering must execute in the trusted parent CLI after the scrubbed build.
   - Cloudflare API tokens and Void platform tokens must not leak into built Worker bundles, `dist/ssr/wrangler.json`, or the app Worker isolate during prerendering.
   - Internal env markers (such as dev remote-browser flags and prerender markers) must be stripped/rejected from user-authored `.env` / `env.ts` and never appear in production builds.
   - The internal prerender path-discovery endpoint must never respond in `vp dev` or deployed Workers.
4. **No cross-binding side effects**: Enabling `browser.remote: "always"` in `vp dev` must not accidentally enable remote proxying for D1, KV, R2, or alter AI behavior; conversely, enabling `remote: true` for DB/KV/R2 must not accidentally enable remote Browser Run in `vp dev`.
5. **No request-cancellation poisoning**: Per-isolate manifest loading must not cache an in-flight or rejected promise that could permanently break later requests in the same isolate.
6. **Input & payload safety**:
   - Manifest parsing must validate structure defensively and guard against prototype-pollution keys (e.g. `__proto__`, `constructor`, `toString`).
   - Platform proxy Browser Run endpoint must enforce auth, project scoping, allowed actions, body-size limits, platform-disabled checks, rate limits, and usage metering before spending browser time.
7. **Compatibility with `output: "server"` + `env.ts`**: Apps with `env.ts` schemas should still discover prerender paths cleanly without production secrets, while route rendering itself continues to respect environment validation.

---

## 6. Review Checklist

- [ ] **API & Types**: Does `RouteParams<P>` work for dynamic HTTP routes, catch-alls, static routes, unions, and WebSocket routes, and reject unknown paths?
- [ ] **Scanner & Warnings**: Are all invalid/mismatched export combinations warned cleanly without false positives on type-only exports?
- [ ] **Zero-overhead invariant**: Is compiled output literally byte-identical when no route has `prerender = true`?
- [ ] **All deploy & build paths**: Do plain `vp build` (Cloudflare + Node/Bun/Deno), `vp preview`, direct Cloudflare Worker deploy, direct Cloudflare static Pages deploy, and managed Void deploy all run prerendering in the right process and upload/serve the generated assets?
- [ ] **Runtime serving**: Are `GET`, `HEAD`, query strings, percent-encoded/non-ASCII slugs, unlisted dynamic slugs, `404`s, live `POST` in the same file, and middleware/auth all handled properly?
- [ ] **Failure modes**: Do non-`200` responses, `Set-Cookie` headers, lazy `ImageResponse` stream errors, `401`/`403` auth errors, `429` rate limits, `429` monthly quota errors, and unsupported platform versions all fail cleanly with helpful messages?
- [ ] **Cache correctness**: Does the disk cache separate local vs. remote backends, canonicalize keys, deduplicate `HEAD` probes per build, respect `Cache-Control` (`no-store`/`no-cache`/`private`/`immutable`/`max-age`/`s-maxage`), and honor `VOID_PRERENDER_CACHE=0`?
- [ ] **Security**: Are credentials kept out of untrusted build subprocesses, Worker isolates, and `dist/` artifacts? Is prototype lookup prevented on manifest keys? Does the proxy enforce metering and limits?
- [ ] **Playground & Docs**: Does `playground/prerender` demonstrate the feature cleanly (favicon, dynamic OG + fallback + 404, RSS, sitemap, `llms.txt`, mixed GET+POST), and are user-facing docs concise, framework-agnostic where applicable, and focused on public behavior?
- [ ] **Tests**: Do unit and integration tests exercise real compiled code, real builds, and real preview/runtime serving rather than mocked copies?

---

## REVIEW-ASTRA-1

**Verdict: Hold merge** — four security/authorization findings (route middleware bypass, public exposure of gated prerender artifacts, post-build project code execution in the credential-bearing deploy process, and Void credentials leaking into the prerender Worker isolate) plus several high-impact correctness issues in redirects, deploy target precedence, `browser.remote` coverage, route-only builds, cache invalidation, rate-limit scheduling, and path matching.

### Critical / Security & Authorization

1. **Per-route middleware composed via `defineHandler(mw, handler)` is skipped on prerender hits**
   - **Where:** `packages/void/src/runtime/routing/prerender-route.ts:95-122`, `packages/void/src/runtime/handler/index.ts:298-312`, `packages/void/src/runtime/handler/composition.ts:18-61`
   - **What happens:** `createPrerenderedHttpRouteHandler()` checks `_void/prerendered.json` and returns the cached `ASSETS` response *before* calling `load()`. Any middleware composed into the route export itself (`export const GET = defineHandler(requireAuth, rateLimit, handler)`) never executes on a prerendered path, violating the requirement that route middleware and auth middleware still run on prerendered routes.
   - **Fix:** When a route matches a prerendered manifest entry, load the route module and inspect `getHandlerComposition(mod[method])`. If composed middleware exist, execute them via `executeComposedHandler(c, composition.middlewares, servePrerenderedAsset)` so middleware still gates/modifies the response while only the leaf handler is bypassed.

2. **Prerendered route bodies and manifest are publicly addressable through static assets**
   - **Where:** `packages/void/src/prerender-render.ts:8-9,419-450`, `packages/void/src/runtime/routing/worker.ts:113-130`, `packages/void/src/router/compile.ts:1699-1713`
   - **What happens:** Writing `/_void/prerendered.json` and `/_void/prerendered/<sha256>` into `dist/client/` makes both the route index and every prerendered response body directly fetchable as static assets (bypassing global middleware, auth middleware, and route middleware that protect the canonical route URL).
   - **Fix:** Block direct public requests to `/_void/prerendered.json` and `/_void/prerendered/*` at the Worker/edge/Node asset layer (or store/protect internal `_void` assets so only internal `ASSETS.fetch(...)` lookups can read them while external HTTP requests receive `404`).

3. **Trusted deploy parent re-executes `void.config.ts` after the scrubbed build**
   - **Where:** `packages/void/src/cli/deploy-cloudflare-build.ts:254-271`, `packages/void/src/cli/deploy-cloudflare-static.ts:474-504`, `packages/void/src/cli/deploy-managed-full.ts:180-190`, `packages/void/src/prerender.ts:359`, `packages/void/src/config-loader.ts:24-40`
   - **What happens:** `createCloudflarePrerenderRunner()` calls `readConfig(root)` again inside the credential-bearing parent CLI *after* the untrusted Vite build subprocess ran. `loadTypedVoidConfigFile()` sets `moduleCache: false` and evaluates `void.config.ts` via `jiti` in the parent process, which holds Cloudflare/Void credentials and process env — breaking the credential-isolation boundary if a malicious build plugin modifies `void.config.ts` or runs code on re-import.
   - **Fix:** Pass the already-loaded, validated `voidConfig` object from the parent deploy orchestrator into `prerenderPages()` / `collectPrerenderPaths()` instead of re-evaluating `void.config.ts` post-build.

4. **Void platform token and Access credentials still enter the app Worker isolate during prerendering**
   - **Where:** `packages/void/src/prerender.ts:170-188,381-399,430-438`
   - **What happens:** Although Browser Run calls go through the host-side `BrowserRunShim` bridge, `createCloudflarePrerenderRunner()` still passes `voidToken` and `scopedAccessCredentials` into `buildPrerenderBindings()` and injects `__VOID_TOKEN` / `__VOID_ACCESS_CREDENTIALS` into the app Worker's Miniflare `bindings`. In standalone linked `vp build`, `voidToken` falls back to `getToken(root)` (the user's full platform login token, not a project-scoped prerender token). Any route/page code executed during prerendering (or via `cloudflare:workers` `env`) can read those bindings unless strictly needed for `remoteMode`.
   - **Fix:** Do not inject `__VOID_TOKEN`, `__VOID_PROJECT_ID`, `__VOID_PROXY_URL`, or `__VOID_ACCESS_CREDENTIALS` into the app Worker bindings when only Browser Run needs them (i.e., when `remoteMode` is off and no remote D1/KV/R2/AI binding requires them), keeping credentials exclusively in the host-side bridge.

### High-Impact Correctness Issues

5. **Redirects can silently pass the strict `200` requirement during Cloudflare prerendering**
   - **Where:** `packages/void/src/prerender.ts:559-560`, `packages/void/src/prerender-render.ts:383-390`
   - **What happens:** `runner.fetchPath(path)` calls `mf.dispatchFetch(\`http://localhost\${path}\`)` without `{ redirect: 'manual' }`. Miniflare's `Request` defaults to `redirect: 'follow'` (verified directly against the installed `miniflare` package), so a prerendered route returning `301`/`302` to a `200` target will be followed and cached under the original route URL instead of failing the build. The unit test in `prerender-routes.test.ts:289-291` bypasses `dispatchFetch` and returns a raw `302` directly, masking this bug.
   - **Fix:** Pass `{ redirect: 'manual' }` in `runner.fetchPath()` (and for `fetchRoute` calls) so `3xx` responses are returned verbatim and rejected by the `status !== 200` check (while page prerendering in `renderPrerenderPaths` already explicitly handles `301/302/303/307/308` + `Location`).

6. **One-off managed deploys (`void deploy --platform void`) can choose the wrong Browser Run backend**
   - **Where:** `packages/void/src/prerender.ts:269-320`, `packages/void/src/cli/deploy-managed-full.ts:180-190`
   - **What happens:** `resolvePrerenderBrowserBackend()` checks `readDeploymentPlatform(input.root)` from `.void/project.json`. If a project has `platform: 'cloudflare'` saved and the user runs a one-off `void deploy --platform void`, `runFullDeploy` passes `projectId` and a freshly minted `voidToken`, yet `platform === 'cloudflare'` enters the Cloudflare branch and skips `tryVoidProxy()` entirely — rendering against Cloudflare or falling back to local Chromium instead of the selected Void platform proxy.
   - **Fix:** When explicit Void deploy credentials (`options.projectId` + `options.voidToken`) are passed by `runFullDeploy`, prefer the `void-proxy` backend unconditionally (or pass an explicit `browserBackend` / target flag from `runFullDeploy`).

7. **`browser.remote` does not cover `vp preview` or direct `env.BROWSER` calls in managed `vp dev`**
   - **Where:** `packages/void/src/plugin-cloudflare.ts:79-81`, `packages/void/src/plugin-worker-bindings.ts:268-293,553-573`, `packages/void/src/runtime/image/generate/browser-run/index.ts:14-45`
   - **What happens:**
     - During `vp preview`, `plugin-cloudflare.ts` returns early on `if (environment.isPreview) return;` before `mergeBindings` runs, so `browser.remote: "always"` / `"build"` has no effect on live preview fallback renders.
     - In managed `vp dev` with `browser.remote: "always"`, only `void/image`'s `browserRunRenderer` checks `env.__VOID_BROWSER_REMOTE === '1'`; direct `env.BROWSER.quickAction(...)` calls still hit local Miniflare Chromium.
     - Also, `plugin-worker-bindings.ts:556-573` injects `__VOID_TOKEN`/`__VOID_PROJECT_ID` for remote browser dev, which has a cross-binding side effect on `void/ai` (`packages/void/src/runtime/ai/index.ts:321-325` selects the Void HTTP proxy whenever `__VOID_TOKEN` and `__VOID_PROJECT_ID` are present, even if the app didn't opt into Void AI or expected direct/unconfigured AI behavior).
   - **Fix:** Document or wire `vp preview` and direct `env.BROWSER` consistently with the matrix in `docs/reference/config.md`, and isolate Browser Run dev credentials from AI backend detection (e.g., dedicated browser proxy vars or an explicit AI gate so enabling `browser.remote: "always"` cannot alter `void/ai` behavior).

8. **Route-only prerender builds execute unrelated page/SSR `getPrerenderPaths()`, and managed deploys run route discovery twice**
   - **Where:** `packages/void/src/router/compile.ts:976-1040`, `packages/void/src/prerender.ts:608-610`, `packages/void/src/cli/deploy-managed-full.ts:171-197,341-365`
   - **What happens:** `__voidCollectPrerenderPaths` always executes dynamic page `getPrerenderPaths()` and SSR `getPrerenderPaths()`, even when `prerenderStaticPages: false` (`output: "server"`). Adding a single static `routes/feed.xml.ts` with `export const prerender = true` causes standalone `vp build` to execute dynamic page path discovery and then discard `collected.paths` — breaking builds whose page `getPrerenderPaths()` depends on deploy-time data/bindings. Conversely, during managed `void deploy`, `collectPrerenderPaths()` at `deploy-managed-full.ts:353` hits the same endpoint again and re-runs every dynamic route's `getPrerenderPaths()` only to discard `routes`.
   - **Fix:** Accept a scope parameter on `POST /__void/prerender-paths` (e.g. `{ pages: boolean, routes: boolean }`) so route-only builds skip page discovery and ISR edge-warming discovery skips route discovery.

9. **API-only Node/Bun/Deno apps leave stale prerendered route artifacts after the last route opts out**
   - **Where:** `packages/void/src/plugin-prerender.ts:37-41`, `packages/void/src/plugin-node-target.ts:218-244`
   - **What happens:** For API-only Node targets (no `pages/` directory), `nodeTargetPlugin` builds only the `ssr` environment and never wipes `dist/client/`. When a user removes `export const prerender = true` from the last flagged route, `hasPrerenderedRoutesSync()` returns `false` and `prerenderPlugin` returns early without calling `cleanPrerenderedRoutesOutput(clientDir)`, leaving stale `dist/client/_void/prerendered.json` and `dist/client/_void/prerendered/*` files on disk.
   - **Fix:** Call `cleanPrerenderedRoutesOutput(join(resolveDistDir(root), 'client'))` whenever `prerenderPlugin` runs a build with `!hasRoutes` (no Miniflare or Node child boot required — just removing the two paths if they exist).

10. **Remote asset URL extraction misses `srcset` and inline `addStyleTag[].content` CSS URLs**
    - **Where:** `packages/void/src/prerender-browser-cache.ts:48-49,98-144`
    - **What happens:** `extractRemoteAssetUrls()` only scans `src=`, `href=`, CSS `url(...)` in `options.html`, and `{ url }` entries in `addStyleTag`/`addScriptTag`. Verified directly: `<img srcset="https://cdn.example/logo.png 1x, https://cdn.example/logo2.png 2x">` and `addStyleTag: [{ content: 'h1 { background: url(https://cdn.example/bg.png) }' }]` both return `[]`. With zero recorded remote assets, the disk cache treats those renders as pure-local and reuses them indefinitely across builds without revalidation.
    - **Fix:** Also extract `http(s)://` URLs from `srcset` attributes in `options.html` and from `url(...)` / `@import` in `addStyleTag[].content`.

11. **Rate-limit retry serialization sleeps separately from the retried fetch, causing thundering herds and excess retries**
    - **Where:** `packages/void/src/prerender-browser-bridge.ts:329-383`
    - **What happens:** When 12 concurrent requests hit `429` together, each request queues `await runSerialized(() => sleep(waitMs))` and then loops around to queue `await runSerialized(() => invokeRemoteOnce(...))`. Because sleeps and fetches are queued as separate serialized tasks, all 11 remaining `sleep(10s)` calls drain before the retried fetches run back-to-back, causing bursts of `429`s on every wave. Verified with a fake-clock simulation of 12 renders against a 1-request-per-10s limit: the bridge burned **420 simulated seconds and 41 retries** instead of ~110s and ~11 retries.
    - **Fix:** Track a shared `nextAllowedAt` timestamp (updated from `retryAt`/`Retry-After` on every `429`), and inside a single `runSerialized` critical section wait until `nextAllowedAt` and immediately execute `invokeRemoteOnce()`, spacing retries cleanly one per window.

12. **Path encoding and unnamed catch-all mismatches between build/types and runtime lookup**
    - **Where:** `packages/void/src/router/compile.ts:1021-1035`, `packages/void/src/runtime/routing/prerender-route.ts:102-103`, `packages/void/src/runtime/routing/prerender-path.ts:25-30`, `packages/void/src/codegen/route-types.ts:368-372`, `packages/void/src/routes-stub.ts:29-33`
    - **What happens:**
      - Static segments containing non-ASCII characters or spaces (e.g. `routes/café/feed.xml.ts` or `routes/café/[slug].ts`) are pushed into the manifest unencoded (`/café/one`), whereas runtime lookup uses `new URL(c.req.url).pathname` which is percent-encoded (`/caf%C3%A9/one`), causing silent cache misses on every request. (Verified: `buildPrerenderPath('/café/:id', { id: 'one' }, ...)` returns `'/café/one'`, while `new URL('http://localhost/café/one').pathname` is `'/caf%C3%A9/one'`.)
      - For unnamed catch-all routes (`routes/docs/[...].ts`), `RouteParams<'/docs/[...]'>` resolves to `Record<string, never>` (allowing `{}` and rejecting `{ '*': 'a' }`), whereas `buildPrerenderPath('/docs/*', {}, ...)` throws `Missing route param "*"`.
    - **Fix:** Normalize manifest keys through `new URL(path, 'https://void.invalid').pathname` when emitting `_void/prerendered.json` (and when building static route entries), and align unnamed `[...]` catch-all handling between `RouteParams<P>` and `buildPrerenderPath()` (or document/reject unnamed catch-all prerendering consistently).

### Minor Notes

- **Build-error kind label in `output: "static"`:** `plugin-prerender.ts:79`, `deploy-cloudflare-build.ts:275`, `deploy-cloudflare-static.ts:502`, and `deploy-managed-full.ts:195` pass `isStatic ? 'page' : 'route'` to `assertNoPrerenderFailures(result.failed, ...)`, so a failing prerendered route in an `output: "static"` app is reported as `1 page(s) failed to prerender` instead of `route` or `path`.
- **`hasPrerenderedRoutesSync` vs `export * from`:** Unlike `pages/scan.ts`, `detectRouteExports()` does not emit a warning when a route file uses `export * from '...'` (`settings.exportsAll`), which could silently hide a re-exported `prerender` flag.
- **Test coverage gaps:** Add regression tests covering (1) `defineHandler(middleware, handler)` running on prerendered route hits, (2) blocking direct public fetches to `/_void/prerendered.json` and `/_void/prerendered/<hash>`, (3) real Miniflare `302 -> 200` redirect rejection during route prerendering, (4) `void deploy --platform void` from a Cloudflare-configured project, and (5) `srcset` / `addStyleTag[].content` cache invalidation.

---

## REVIEW-FABLE-1

Reviewed the full staged diff against this guide. Two blocking bugs, six medium issues, and a set of smaller ones.

Method: the main findings were reproduced by building throwaway fixtures in a temp directory against the current `packages/void/dist`, and by driving the real bridge code with a virtual clock. The fixtures are deleted. The test suites were not run.

### Blocking

1. **Rate-limit handling fails Workers Free builds** (`prerender-browser-bridge.ts`, `invokeRemoteWithRetry` / `runSerialized`). Each 429'd request queues its own serialized sleep, and after the sleeps the retries run back-to-back with no spacing, so only one succeeds per round. Simulating Cloudflare's Free limit (1 Quick Action per 10 s, `Retry-After: 10`) with 1.5 s renders and the real bridge code:

   | Uncached renders | Result  | Time taken | Ideal time |
   | ---------------- | ------- | ---------- | ---------- |
   | 8                | 1 fails | ~286 s     | 70 s       |
   | 12               | 5 fail  | ~532 s     | 110 s      |
   | 100              | 8 fail  | ~27 min    | ~16.5 min  |

   Remote is the default for `vp build` and deploy, so this is the default Free experience. It needs a shared "not before" gate and spacing learned from `Retry-After`, not per-request sleeps.

2. **Redirects are followed and baked on Cloudflare** (`prerender.ts`, `fetchPath` → `mf.dispatchFetch` without `redirect: 'manual'`). A flagged route returning `302 → /feed.xml` built successfully, and the manifest stored the feed's body under `/redir`. This breaks the strict-200 rule (§4.3), and an external redirect would be fetched from the internet and baked. The unit test only covers a mocked fetch; the Node runner is unaffected.

### Medium

3. **Node target prerenders twice when the app has `pages/`** (`plugin-prerender.ts`). Vite builds each environment with its own plugin instance (`sharedPlugins: false`), so the `ran` flag is not shared: the client `closeBundle` runs, then the new Node branch in `buildApp` runs again. A copy of `playground/node-static` logged every page twice. This is a regression; the old `buildApp` returned early for Node.

4. **Miniflare's `mf-content-encoding: gzip` header is recorded and served** for every compressible prerendered route. It showed up in the manifest and in `vp preview` responses (`GET` and `HEAD`), and the `playground/prerender/dist` manifest has it four times. Add it to `STRIPPED_ROUTE_HEADERS` or fetch with `Accept-Encoding: identity`.

5. **Static routes with non-ASCII or space filenames are never served prebuilt.** The manifest key is the raw pattern (`/ünï.txt`) but the runtime compares the encoded pathname (`/%C3%BCn%C3%AF.txt`), so the live handler ran on every request. Dynamic slugs match only in the exact `encodeURIComponent` form: `/tags/c:d`, `/tags/x+y` and lowercase `%c3%a9` all fell through to live. Normalise both sides the same way (§4.3 "identically at build time and request time").

6. **Per-route middleware is frozen at build time.** With `defineHandler(mw, handler)`, a middleware that echoes `Origin` baked `none` and replayed it for every caller. §4.4 says route middleware must still apply; only global `middleware/` does. This affects per-route `cors()`, auth and rate limiting, and the docs don't mention it.

7. **Free daily quota is not recognised as quota.** Cloudflare documents the error as "Browser time limit exceeded for today", which `isMonthlyQuotaError`'s regex (`daily|monthly` + `quota|limit`) does not match. A mock returning that message got seven requests (one plus six retries) instead of failing immediately (§4.7). The mock's JSON envelope was a guess; the message string is the documented one.

8. **The failure reason is lost for lazy `ImageResponse`.** A 403 produced `1 route(s) failed to prerender: /card: terminated`. The actionable hint only appears in workerd's uncaught-exception log above it, and ends with a double period.

### Low

9. **Manifest and raw bytes are publicly reachable.** `/_void/prerendered.json` and `/_void/prerendered/<sha>` both returned 200 in preview. The manifest lists every path, hash and header set; adding these paths to `run_worker_first` and returning 404 from the Worker would close it.

10. **The Browser Run backend is resolved eagerly** in `createCloudflarePrerenderRunner`. Any build that starts the runner with a browser binding spawns `cf auth token` or prints the "falling back to local Chromium" warning, even if nothing rendered uses the browser. Resolving on the first `quickAction` avoids both.

11. **A one-off `void deploy --platform void` on a project saved as Cloudflare never tries the Void proxy** (`resolvePrerenderBrowserBackend` branches on the saved platform). The managed deploy should pass its backend explicitly.

12. **Disk cache gaps:**
    - It is never pruned, and the playground's OG card embeds a timestamp, so every build adds entries and never hits.
    - Writes are not atomic.
    - URL extraction misses `@import "https://…"`, `srcset` and unquoted attributes, so those renders count as having no external assets and are cached forever.

13. **Manifest loading:** a missing manifest is refetched on every request to a flagged route, and the manifest is pretty-printed, which inflates the per-isolate fetch and parse for large sets.

14. **Not verified against real Cloudflare.** All coverage is mocked. Three things need a live check:
    - The REST path: Cloudflare's docs now show `/browser-run/…`, the code calls `/browser-rendering/…`.
    - The permission name in the 403 hint.
    - Whether the default OAuth session carries a Browser Run scope. Email has an explicit missing-scope flow; this has none, so "log in again" may not fix a 403.

15. **Docs:**
    - The `browser.remote` table says `vp preview` is remote, but live renders in preview use local Chromium.
    - `"always"` in dev on a Void platform only covers `void/image`, not `env.BROWSER`.
    - Nothing says build-time renders read local bindings, so a DB-backed feed bakes local or empty data.
    - `packages/void/skills/void/SKILL.md` was not updated.

16. **Tests:**
    - The throttle test asserts `<= 4` with concurrency 4, which always passes.
    - The playground and no-flagged-routes integration builds inherit ambient Cloudflare credentials without pinning `VOID_BROWSER_REMOTE=never`.
    - There is no coverage for redirects through the real runner, Node with pages, per-route middleware, the dev `"always"` binding isolation (invariant 4), or the two parent-CLI deploy flows.

17. **Proxy:**
    - The 5 s body deadline with up to 8 MiB payloads at concurrency 12 can return 408, which is not retried.
    - `/browser/quick-action` is now reachable by any tenant holding a proxy token; it is metered, so please confirm that is intended.
    - Auth, project pinning, action allow-list, disabled checks, rate limit and metering order all look correct.

18. **Minor:**
    - `plugin-prerender.ts` copies the whole `dist/client` a second time just to add `_void/prerendered*`.
    - Route failures in static output are labelled "page(s)".
    - A static site with one prerendered `sitemap.xml` route loses the thin static deploy path.

### Checked and fine

- **Zero overhead:** every compile addition is gated on flagged routes, so unflagged apps compile unchanged, and no manifest was written in that case.
- **Storage safety:** `..` in `getPrerenderPaths()` fails the build, and `/files/a` and `/files/a/b` do not collide.
- **Runtime serving:** query strings are ignored, `HEAD` returns headers with no body, and `routing.trailingSlash` does not redirect `/feed.xml`.
- **Credential isolation:** deploy builds skip the plugin and tokens stay in the Node host.
- **Manifest parsing:** it uses own-property lookup and caches no in-flight promise.
- **Scope:** framework plugin lists and the cache-warming list are untouched.


---

## REVIEW-NEON-1

### High Severity

1. **Cross-binding side effect in `vp dev`: `browser.remote: "always"` injects `__VOID_TOKEN` / `__VOID_PROJECT_ID` / `__VOID_PROXY_URL`, which hijacks `void/ai` (`packages/void/src/plugin-worker-bindings.ts:556-573`, `packages/void/src/runtime/ai/index.ts:320-325`)**
   - Violates **Invariant #4**. On a non-Cloudflare destination in `vp dev`, enabling `browser.remote: "always"` injects `__VOID_TOKEN`, `__VOID_PROJECT_ID`, and `__VOID_PROXY_URL` into `result.vars`.
   - `runtime/ai/index.ts` `resolveBackend()` checks `typeof runtimeEnv.__VOID_TOKEN === 'string' && typeof runtimeEnv.__VOID_PROJECT_ID === 'string'` as Priority 2, **before** Priority 3 (direct `AI` binding). Enabling `browser.remote: "always"` can therefore silently switch `void/ai` from a direct `cloudflare.ai` binding to the Void HTTPS proxy.
   - **Fix**: Pass browser-dedicated dev vars (e.g. `__VOID_BROWSER_TOKEN`, `__VOID_BROWSER_PROJECT_ID`, `__VOID_BROWSER_PROXY_URL`, listed in `INTERNAL_ENV_KEYS`), or gate AI's Priority 2 on a dedicated AI-proxy marker.

2. **Credential isolation & one-off `--platform` override bugs in `packages/void/src/prerender.ts:269-325, 371-399`**
   - **Cloudflare deploys / builds leak or fail on Void credentials** (`prerender.ts:371-399`): Because Void preserves existing `.void/project.json` project links when switching targets, `createCloudflarePrerenderRunner()` still falls back to `readProjectIdField(root)` → `getToken(root)` → `ensurePlatformProxyAccess()` → `buildPrerenderBindings()` even when `options.cloudflareBrowser` is supplied (direct `void deploy --platform cloudflare`) or `readDeploymentPlatform(root) === 'cloudflare'`. This leaks a Void platform token into the Miniflare app Worker bindings during a Cloudflare deploy, or throws `No connected platform proxy is available` if the Void connection was removed.
   - **One-off `void deploy --platform void` ignores its own prerender token when saved platform is `'cloudflare'`** (`prerender.ts:306-320`): `resolvePrerenderBrowserBackend()` branches on `readDeploymentPlatform(root) === 'cloudflare'` before checking whether the caller (`deploy-managed-full.ts:186-188`) explicitly passed `options.voidToken` + `options.projectId`. Since `void init` defaults saved platform to `'cloudflare'` and `--platform void` is one-off, `tryVoidProxy()` is skipped completely — either calling Cloudflare directly or falling back to local Chromium with a warning.
   - **Unnecessary token exposure / Browser Run setup**: Even when only Browser Run is remote (handled on the Node host via `BrowserRunShim`), `buildPrerenderBindings` still injects `__VOID_TOKEN` into the app Worker isolate bindings; and `collectPrerenderPaths()` (`prerender.ts:578-587`) calls `createCloudflarePrerenderRunner()` which resolves Browser Run backends (potentially invoking `cf auth token` or warning) even though path discovery never renders.
   - **Fix**: Never read Void credentials when deploying/building for Cloudflare (`options.cloudflareBrowser` or `platform === 'cloudflare'` without explicit `options.voidToken`); prefer explicit `options.voidToken` + `options.projectId` over `readDeploymentPlatform(root)` in `resolvePrerenderBrowserBackend()`; skip Browser Run backend resolution during `collectPrerenderPaths()`.

3. **Decompressed bodies paired with stale `Content-Encoding` / `Content-Length` headers in `packages/void/src/prerender-browser-bridge.ts:210, 356-359, 371-374, 454-463`**
   - After reading the decoded body with `await response.arrayBuffer()` or `await response.text()`, `createPrerenderBrowserHostHandler` (on cached `200`s and `429` passthroughs) and `createBrowserShimWorkerScript(true)` re-wrap the body with `new Response(bytes, { status: response.status, headers: response.headers })`.
   - Node `fetch` transparently decompresses `gzip`/`br`/`deflate` responses (e.g. `content`/`markdown`/`scrape`/`snapshot` quick actions and JSON `429` error bodies) while retaining `content-encoding` and the compressed `content-length` on `response.headers`. Forwarding those headers with uncompressed bytes causes decoding/length errors downstream.
   - **Fix**: Clone `response.headers` into a new `Headers` and strip `content-encoding`, `content-length`, and `transfer-encoding` before constructing the new `Response`.

4. **Static routes (and static prefixes of dynamic routes) with spaces or non-ASCII characters never match at runtime (`packages/void/src/router/compile.ts:1022`, `packages/void/src/prerender-render.ts:422-441`, `packages/void/src/runtime/routing/prerender-route.ts:102-104`)**
   - `compile.ts` emits static route patterns unencoded (e.g. `"/café.txt"`, `"/my feed.xml"`), and `buildPrerenderPath()` only percent-encodes dynamic param values, leaving static prefixes unencoded (`"/café/hello%20world"`).
   - `renderPrerenderRoutes()` writes the raw string as the key in `_void/prerendered.json`, whereas `createPrerenderedHttpRouteHandler()` looks up `new URL(c.req.url).pathname` (always percent-encoded, e.g. `"/caf%C3%A9.txt"`). `Object.hasOwn(manifest, pathname)` therefore always returns `false` and silently falls back to the live handler.
   - **Fix**: Canonicalize manifest keys using `new URL(path, 'http://localhost').pathname` in `renderPrerenderRoutes()`.

### Medium Severity

5. **429 retry logic multiplies wait time across concurrent workers (up to 12× serial sleeps) and does not wire throttling/concurrency to prerendered pages (`packages/void/src/prerender-browser-bridge.ts:329-383`, `packages/void/src/prerender.ts:619-631`)**
   - In `invokeRemoteWithRetry()`, each of up to 12 in-flight workers hitting `429` simultaneously computes `waitMs = computeRateLimitWaitMs(response, parsedBody, now())` **before** entering `runSerialized(() => sleep(waitMs))`. All 12 workers then sleep sequentially (~123s instead of ~10s), and the first worker's retry queues behind the other 11 sleeps.
   - **Fix**: Track a shared `nextAllowedAt` timestamp and compute the remaining sleep (`Math.max(0, nextAllowedAt - now())`) inside `runSerialized` right before retrying.
   - Also, `prerender.ts:619-631` does not pass `runner.throttle` or `runner.routeConcurrency` to `renderPrerenderPaths()`, so prerendered static pages using Browser Run stay capped at concurrency `4` (not `12` for remote) and don't shed extra worker loops on `429`.

6. **Legacy `cloudflare.browser.remote: true` is not overridden by `browser.remote` / `VOID_BROWSER_REMOTE` in `vp dev` on non-Cloudflare destinations (`packages/void/src/plugin-worker-bindings.ts:283-293`)**
   - The `else if (!useRemoteBrowserInDev && resolvedBrowserRemote === true)` branch that sets `remote: false` is gated on `directCloudflareDestination`. On an unsaved or Void-linked project that still has legacy `cloudflare.browser.remote: true`, setting `browser.remote: "never"` or `VOID_BROWSER_REMOTE=never` leaves `remote: true` active in `vp dev`.
   - **Fix**: Always clear `remote: false` when `!useRemoteBrowserInDev && resolvedBrowserRemote === true`, gating only `remote: true` on `directCloudflareDestination`.

7. **`BrowserRunShim` omits Browser Sessions RPC methods in both remote and local modes (`packages/void/src/prerender-browser-bridge.ts:155-220`)**
   - In remote mode, `BrowserRunShim` only implements `quickAction()` and `fetch()` (returning `501`). Calling RPC methods like `env.BROWSER.launch()`, `acquire()`, `listSessions()`, or `limits()` (all guarded on `platform/packages/proxy/src/browser.ts:292-321`) fails with an opaque workerd RPC `TypeError` instead of the actionable message mentioning `VOID_BROWSER_REMOTE=never`.
   - In local mode (`browser.remote: "never"`), wrapping `LOCAL_BROWSER` without forwarding those RPC methods breaks local prerendering code that calls them.

8. **Concurrent non-atomic writes to shared content-addressed / disk-cache paths (`packages/void/src/prerender-render.ts:421`, `packages/void/src/prerender-browser-cache.ts:361-362`)**
   - In `renderPrerenderRoutes()`, concurrent workers producing identical SHA-256 bytes race on `writeFileSync(join(clientDir, file), bytes)`. In `PrerenderBrowserCache.set()`, concurrent renders with the same key (or interrupted builds) can corrupt `.bin`/`.json` files because writes aren't atomic.
   - **Fix**: Deduplicate digest writes in `renderPrerenderRoutes()` (or atomic write), and write temp-file + `renameSync` in `PrerenderBrowserCache.set()` (`binPath` before `metaPath`).

### Low / Polish & Docs

9. **Uncanceled non-`ok` `ASSETS` response bodies (`packages/void/src/runtime/routing/prerender-route.ts:65-67, 106-118`)**
   - Cancel `response.body` when `!response.ok` in `createPrerenderedRouteManifestLoader` and `asset.body` when `!asset.ok` in `createPrerenderedHttpRouteHandler` before falling through to the live handler.

10. **Minor diagnostics & docs accuracy**
    - `packages/void/src/router/compile.ts:1026`: Hardcodes `` `routes/${route.filePath}` `` in `buildPrerenderPath` error labels instead of using the configured relative `routesDir` (unlike `pagesDirRelative` on line 986).
    - `packages/void/src/router/scan.ts:114-118`: When `prerender` is non-literal/re-exported alongside `getPrerenderPaths()`, both the unreadable-`prerender` warning and the "without `export const prerender = true`" warning fire for the same file.
    - `packages/void/src/plugin-prerender.ts:79` / `deploy-cloudflare-build.ts:275` / `deploy-managed-full.ts:195`: Passing `isStatic ? 'page' : 'route'` reports a failing prerendered route in `output: "static"` as `"N page(s) failed to prerender"`.
    - `docs/reference/config.md:133`: States `browser.remote` covers both `void/image` and `env.BROWSER`, but on a Void platform project during `vp dev` with `browser.remote: "always"`, only `void/image` routes to `/browser/quick-action` while direct `env.BROWSER.quickAction()` stays on local Chromium.
    - `docs/guide/edge/prerendering.md`: Worth noting briefly that file-based `middleware/` and edge rules still run on prerendered routes, while inline middleware passed to `defineHandler(mw, fn)` is skipped alongside the handler on prerendered hits.

### Test Coverage Gaps (per `REVIEW.md` §6)

- **`RouteParams<P>` compile-time type tests**: Only string-matching in `.d.ts` exists (`prerender-routes.test.ts:97-117`). Add real `expectTypeOf` / `@ts-expect-error` tests (e.g. in `route-url-builder.typecheck.ts`) for dynamic HTTP routes, named/unnamed catch-alls, static routes (`Record<string, never>`), unions, WebSocket routes, and rejection of unknown patterns.
- **`plugin-browser-config.test.ts`**: No tests for `browser.remote` in `vp dev` (Cloudflare vs. Void destinations, legacy `cloudflare.browser.remote` override, and Invariant #4 no-cross-binding-side-effect regression).
- **Deploy orchestrator coverage**: No unit/integration tests for `resolveCloudflareBrowserPrerenderAuth`, `deploy-cloudflare-build.ts` / `deploy-cloudflare-static.ts` parent-CLI prerendering + `.cloudflare/output` asset copy, or `deploy-managed-full.ts` with `hasPrerenderedRoutes` in `output: "server"` (and confirming `collectPrerenderPaths` excludes prerendered route URLs from edge-cache warming).
- **Missing targeted unit/integration cases**:
  - `routing.trailingSlash: true` with prerendered routes.
  - `middleware/` + auth middleware + edge rules executing on prerendered route requests.
  - Defensive manifest parsing in `prerender-route.ts` (malformed JSON, invalid entry shape, prototype keys, and non-caching of failed/rejected manifest loads).
  - `scanRoutes()` warning cases (no `GET`, dynamic route missing `getPrerenderPaths()`, `getPrerenderPaths()` without `prerender = true`, `.dev` route exclusion, deduplication, and type-only exports).
  - `prerender-browser-bridge.ts`: `401`, OAuth `403`, `Retry-After` seconds/date headers, concurrent `429` retry serialization, `BrowserRunShim` `501` session error, and compressed upstream responses.

---

## REVIEW-NEON-UNIFIED

Cross-checked all findings from `REVIEW-ASTRA-1`, `REVIEW-FABLE-1`, and `REVIEW-NEON-1` directly against the codebase, installed dependencies (`miniflare`, `cf`), `playground/prerender/dist`, and current Cloudflare Browser Run documentation.

**Verdict: Hold merge** — 5 verified security/authorization & isolation findings and 11 high-impact correctness/runtime bugs (including broken Workers Free 429 scheduling, Cloudflare redirect baking, Node+pages double-prerendering, leaked `mf-content-encoding` / stale `Content-Encoding` headers, pathname matching mismatches, and swallowed lazy `ImageResponse` errors).

### Critical / Security & Authorization

1. [x] **Per-route middleware composed via `defineHandler(mw, handler)` is skipped on prerender hits**
   - **Refs:** `REVIEW-ASTRA-1 #1`, `REVIEW-FABLE-1 #6`, `REVIEW-NEON-1 #10` *(spotted behavior, misclassified as a docs-only note)*
   - **Verified:** Confirmed (`packages/void/src/runtime/routing/prerender-route.ts:95-122`, `packages/void/src/runtime/handler/index.ts:298-312`, `packages/void/src/runtime/handler/composition.ts:18-61`). `createPrerenderedHttpRouteHandler()` returns the cached `ASSETS` response before loading the route module, bypassing per-route auth, rate-limiting, or dynamic CORS middleware (freezing build-time headers) in violation of §4.4.
   - **Fix:** On a manifest hit, load the route module and check `getHandlerComposition(mod[method])`. If composed middleware exist, run `executeComposedHandler(c, composition.middlewares, servePrerenderedAsset)` so middleware execute while only the leaf handler is bypassed.

2. [x] **Prerendered manifest (`/_void/prerendered.json`) and response bodies (`/_void/prerendered/<sha256>`) are publicly addressable via static assets**
   - **Refs:** `REVIEW-ASTRA-1 #2`, `REVIEW-FABLE-1 #9`
   - **Verified:** Confirmed (`packages/void/src/prerender-render.ts:8-9,419-450`, `packages/void/src/runtime/routing/worker.ts:113-130`, `packages/void/src/asset-routing.ts:89-101`, `packages/void/src/router/compile.ts:1699-1713`). Direct requests to `/_void/prerendered.json` and `/_void/prerendered/<sha256>` return `200` through `ASSETS` fallback (and bypass the Worker altogether on `apiWorkerFirst` apps) and Node `serveStatic`, exposing gated route outputs and the full route/header index past path-scoped or route middleware.
   - **Fix:** Route `/_void/prerendered.json` and `/_void/prerendered/*` through `run_worker_first` on Cloudflare and return `404` for external requests in Worker/edge/Node asset layers while allowing internal `ASSETS.fetch(...)` lookups.

3. [ ] **Trusted deploy parent CLI re-executes `void.config.ts` via `jiti` after the untrusted build subprocess**
   - **Refs:** `REVIEW-ASTRA-1 #3`
   - **Verified:** Confirmed (`packages/void/src/prerender.ts:359`, `packages/void/src/config-loader.ts:29-35`, `packages/void/src/cli/deploy-cloudflare-build.ts:262-271`, `packages/void/src/cli/deploy-cloudflare-static.ts:489-498`, `packages/void/src/cli/deploy-managed-full.ts:180-190,353-365`). `createCloudflarePrerenderRunner()` calls `readConfig(root)` (`moduleCache: false`) inside the credential-bearing parent process *after* arbitrary Vite build plugins ran, breaking Invariant #3 if build code modifies `void.config.ts`.
   - **Fix:** Pass the already-loaded, validated `voidConfig` from the deploy orchestrator into `prerenderPages()` / `collectPrerenderPaths()` instead of re-reading `void.config.ts` post-build.

4. [ ] **Void platform tokens and Access credentials still enter the Miniflare app Worker isolate during prerendering (and on Cloudflare deploys with stale `.void/project.json`)**
   - **Refs:** `REVIEW-ASTRA-1 #4`, `REVIEW-NEON-1 #2` *(note: `REVIEW-FABLE-1` falsely marked credential isolation as "Checked and fine")*
   - **Verified:** Confirmed (`packages/void/src/prerender.ts:170-188,371-399,430-438`). Even though Browser Run runs on the Node host via `BrowserRunShim`, `createCloudflarePrerenderRunner()` injects `__VOID_TOKEN` (including the full platform login token from `getToken(root)` on standalone linked builds) and `__VOID_ACCESS_CREDENTIALS` into the app Worker's Miniflare `bindings`, where user code can read them via `cloudflare:workers` `env`. Moreover, when `.void/project.json` retains a prior Void `projectId`, direct Cloudflare deploys (`options.cloudflareBrowser`) still fall through to `readProjectIdField(root)` → `getToken(root)` → `ensurePlatformProxyAccess()`, leaking Void credentials or failing when the Void connection is absent.
   - **Fix:** Never read Void credentials when targeting Cloudflare (`options.cloudflareBrowser` or saved `platform === 'cloudflare'` without explicit `options.voidToken`), and omit `__VOID_TOKEN`/`__VOID_PROJECT_ID`/`__VOID_PROXY_URL`/`__VOID_ACCESS_CREDENTIALS` from app Worker bindings unless `remoteMode` (or remote D1/KV/R2/AI) requires them.

5. [ ] **Cross-binding side effect in `vp dev`: `browser.remote: "always"` injects `__VOID_TOKEN`/`__VOID_PROJECT_ID`, silently hijacking `void/ai`**
   - **Refs:** `REVIEW-ASTRA-1 #7`, `REVIEW-NEON-1 #1`
   - **Verified:** Confirmed (`packages/void/src/plugin-worker-bindings.ts:556-573`, `packages/void/src/runtime/ai/index.ts:320-325`). Violates Invariant #4: `runtime/ai/index.ts`'s `resolveBackend()` picks the Void HTTP proxy (Priority 2) whenever `__VOID_TOKEN` and `__VOID_PROJECT_ID` are set, ahead of a direct `AI` binding (Priority 3).
   - **Fix:** Use browser-dedicated dev vars (e.g. `__VOID_BROWSER_TOKEN`, `__VOID_BROWSER_PROJECT_ID`, `__VOID_BROWSER_PROXY_URL`, added to `INTERNAL_ENV_KEYS`) or gate AI Priority 2 on a dedicated AI-proxy marker.

### High-Impact Correctness & Runtime Bugs

6. [ ] **Rate-limit (`429`) retry serialization sleeps separately from retried fetches, causing serial sleep amplification, retry bursts, and Workers Free build failures**
   - **Refs:** `REVIEW-ASTRA-1 #11`, `REVIEW-FABLE-1 #1`, `REVIEW-NEON-1 #5`
   - **Verified:** Confirmed (`packages/void/src/prerender-browser-bridge.ts:329-383`). Concurrent workers hitting `429` compute `waitMs` independently and queue `runSerialized(() => sleep(waitMs))` separately from `runSerialized(() => invokeRemoteOnce(...))`. All sleeps drain sequentially before retries fire back-to-back, exhausting `maxRetries` (6) and failing Workers Free builds (e.g. 5/12 renders fail against Cloudflare's 1 req/10s limit).
   - **Fix:** Maintain a shared `nextAllowedAt` timestamp updated from `retryAt`/`Retry-After` on each `429`, and wait until `nextAllowedAt` inside the same `runSerialized` critical section as `invokeRemoteOnce()` (preserving spacing learned from `Retry-After`).

7. [ ] **Redirects (`301`/`302`/etc.) are silently followed and baked on Cloudflare instead of failing the strict `200` check**
   - **Refs:** `REVIEW-ASTRA-1 #5`, `REVIEW-FABLE-1 #2`
   - **Verified:** Confirmed (`packages/void/src/prerender.ts:559-560`, `packages/void/src/prerender-render.ts:383-390`, verified in installed `miniflare` `followRedirects: request.redirect === "follow"`). `mf.dispatchFetch(\`http://localhost\${path}\`)` omits `{ redirect: 'manual' }`, so a `302` to a `200` route — or an external URL — is followed and baked under the original URL, violating §4.3. Unit tests mocked `fetchRoute` directly and masked this.
   - **Fix:** Pass `{ redirect: 'manual' }` in `runner.fetchPath()` (page prerendering in `renderPrerenderPaths` already explicitly handles `301/302/303/307/308` + `Location`).

8. [ ] **Node target prerenders twice when the app has `pages/`**
   - **Refs:** `REVIEW-FABLE-1 #3`
   - **Verified:** Confirmed (`packages/void/src/plugin-prerender.ts:26-106`, `packages/void/src/plugin-node-target.ts:229-244`). Vite creates separate per-environment plugin instances (`sharedPlugins: false`), so the closure-local `ran` flag is not shared between the `client` environment's `closeBundle()` and `buildApp.handler()`. Both run `prerenderPagesNode()`, rendering every page and route twice.
   - **Fix:** Run Node prerendering in `buildApp.handler()` only (after both `ssr` and `client` builds finish) and remove the duplicate `closeBundle()` trigger, or share run state across environments.

9. [ ] **Decompressed upstream bodies paired with stale `Content-Encoding` / `Content-Length` headers in the Browser Run bridge**
   - **Refs:** `REVIEW-NEON-1 #3`
   - **Verified:** Confirmed (`packages/void/src/prerender-browser-bridge.ts:210,356-359,371-374,454-463`). After decoding responses via `arrayBuffer()` / `text()`, the host bridge and local shim re-wrap uncompressed bytes with raw `response.headers`, keeping upstream `content-encoding` and compressed `content-length` from gzip/br responses (`content`, `markdown`, `scrape`, `snapshot`, JSON `429`s).
   - **Fix:** Clone `response.headers` and delete `content-encoding`, `content-length`, and `transfer-encoding` before constructing the new `Response`.

10. [ ] **One-off managed deploys (`void deploy --platform void`) choose the wrong Browser Run backend when `.void/project.json` saves `platform: "cloudflare"`**
    - **Refs:** `REVIEW-ASTRA-1 #6`, `REVIEW-FABLE-1 #11`, `REVIEW-NEON-1 #2`
    - **Verified:** Confirmed (`packages/void/src/prerender.ts:269-320`, `packages/void/src/cli/deploy-managed-full.ts:180-190`). `resolvePrerenderBrowserBackend()` checks `readDeploymentPlatform(root) === 'cloudflare'` before checking explicit `options.projectId` + `options.voidToken` passed by `runFullDeploy()`, skipping `tryVoidProxy()` completely.
    - **Fix:** Prefer `void-proxy` unconditionally when explicit `options.projectId` + `options.voidToken` (or an explicit `browserBackend`) are supplied by `runFullDeploy()`.

11. [ ] **Static routes and static prefixes with non-ASCII characters or spaces never match at runtime**
    - **Refs:** `REVIEW-ASTRA-1 #12`, `REVIEW-FABLE-1 #5`, `REVIEW-NEON-1 #4`
    - **Verified:** Confirmed (`packages/void/src/router/compile.ts:1022`, `packages/void/src/prerender-render.ts:422-441`, `packages/void/src/runtime/routing/prerender-route.ts:102-104`). Static patterns (e.g. `/café.txt`, `/my feed.xml`) and static prefixes of dynamic routes (`/café/one`) are written unencoded into `_void/prerendered.json`, while runtime looks up percent-encoded `new URL(c.req.url).pathname` (`/caf%C3%A9.txt`), causing silent misses on every request.
    - **Fix:** Canonicalize manifest keys and runtime lookup pathnames identically (see #12 below — simple `new URL(...).pathname` alone is not enough for dynamic sub-delims/escape casing).

12. [ ] **Dynamic slugs with URL-valid sub-delims (`:`, `+`, etc.) or lowercase percent-escapes (`%c3%a9`) miss the manifest at runtime**
    - **Refs:** `REVIEW-FABLE-1 #5`
    - **Verified:** Confirmed (`packages/void/src/runtime/routing/route-url.ts:13-20`, `packages/void/src/runtime/routing/prerender-route.ts:102-104`). `buildPrerenderPath()` uses `encodeURIComponent()` (producing `/tags/c%3Ad`, `/tags/x%2By`, `/tags/caf%C3%A9`), whereas `new URL(c.req.url).pathname` keeps literal `:`/`+` and preserves lowercase `%c3%a9`, so requests to `/tags/c:d`, `/tags/x+y`, or `/tags/caf%c3%a9` fall through to the live handler.
    - **Fix:** Apply the same per-segment canonicalization (decode valid percent-escapes and re-encode with one canonical encoder, preserving `%2F` boundaries) at both manifest write time and runtime lookup time.

13. [ ] **Unnamed catch-all `[...]` mismatch between `RouteParams<P>` (`Record<string, never>`) and `buildPrerenderPath()`**
    - **Refs:** `REVIEW-ASTRA-1 #12`
    - **Verified:** Confirmed (`packages/void/src/codegen/route-types.ts:368-372`, `packages/void/src/routes-stub.ts:29-33`, `packages/void/src/runtime/routing/prerender-path.ts:25-30`, `packages/void/src/runtime/routing/route-url.ts:46-54`). `RouteParams<'/docs/[...]'>` resolves to `Record<string, never>` (forbidding `{ '*': 'a' }`, allowing `{}`), while `buildPrerenderPath('/docs/*', {}, ...)` throws `Missing route param "*"`.
    - **Fix:** Align unnamed `[...]` catch-all handling between `RouteParams<P>` and `buildPrerenderPath()`, or explicitly warn/reject prerendering unnamed catch-all routes in favor of named `[...slug]`.

14. [ ] **Miniflare's internal `mf-content-encoding: gzip` header is recorded into `_void/prerendered.json` and served**
    - **Refs:** `REVIEW-FABLE-1 #4`
    - **Verified:** Confirmed (`packages/void/src/prerender-render.ts:12-18,412-417`; confirmed present 4 times in `playground/prerender/dist/client/_void/prerendered.json` on `/api/posts.json`, `/feed.xml`, `/llms.txt`, and `/sitemap.xml`).
    - **Fix:** Add `'mf-content-encoding'` to `STRIPPED_ROUTE_HEADERS` (and/or pass `Accept-Encoding: identity` when fetching prerendered routes from Miniflare).

15. [ ] **Workers Free daily Browser Run quota error (`"Browser time limit exceeded for today"`) is not recognized by `isMonthlyQuotaError()`**
    - **Refs:** `REVIEW-FABLE-1 #7`
    - **Verified:** Confirmed (`packages/void/src/prerender-browser-bridge.ts:106-125`; confirmed against Cloudflare Browser Run docs). The documented Workers Free daily limit message `"Browser time limit exceeded for today"` does not match `/\b(?:daily|monthly)\s+(?:quota|limit)\b/i`, causing 6 wasted retries instead of immediate failure per §4.7.
    - **Fix:** Extend `isMonthlyQuotaError()` to match `"Browser time limit exceeded"` / `limit exceeded for today` (and `exceeded.*today`) in addition to existing patterns.

16. [ ] **Lazy `ImageResponse` render errors are lost across Miniflare as generic `"terminated"` (and `errorDetail` appends a double period)**
    - **Refs:** `REVIEW-FABLE-1 #8`
    - **Verified:** Confirmed (`packages/void/src/runtime/image/generate/image-response.ts:67-71`, `packages/void/src/prerender-render.ts:405,425-429`, `packages/void/src/runtime/image/generate/browser-run/index.ts:115`). When a lazy `ImageResponse` stream errors on a 403/429 inside workerd, `await response.arrayBuffer()` across Miniflare rejects with undici's generic `TypeError: terminated`, hiding the actionable permission/quota hint in stderr; additionally, line 115 appends `.` onto bridge messages that already end in `.` (`..`).
    - **Fix:** Surface the real Browser Run failure reason to the prerender failure summary (e.g., record last host-bridge error per render or eagerly render when `__VOID_PRERENDER === '1'`), and avoid doubling trailing periods in `browser-run/index.ts:115`.

### Medium — Configuration, Lifecycle, Caching & Shim Completeness

17. [ ] **`vp preview` ignores `browser.remote` (`plugin-cloudflare.ts` returns early when `environment.isPreview`)**
    - **Refs:** `REVIEW-ASTRA-1 #7`, `REVIEW-FABLE-1 #15`
    - **Verified:** Confirmed (`packages/void/src/plugin-cloudflare.ts:79-81`, `packages/void/src/plugin-cloudflare-preview.ts:32-66`, `docs/reference/config.md:144-149`). Live fallback renders in `vp preview` always run local Chromium regardless of `browser.remote: "always"` / `"build"`, contradicting the config matrix in §2 and `docs/reference/config.md`.
    - **Fix:** Either wire `browser.remote` into `withLocalPreviewBindings` for live preview fallback renders, or update the spec/docs matrix to clarify that `vp preview` serves remote-built prerendered artifacts while live fallback routes use local Chromium.

18. [ ] **`browser.remote: "always"` in managed `vp dev` only routes `void/image`, not direct `env.BROWSER.quickAction()` calls**
    - **Refs:** `REVIEW-ASTRA-1 #7`, `REVIEW-FABLE-1 #15`, `REVIEW-NEON-1 #10`
    - **Verified:** Confirmed (`packages/void/src/plugin-worker-bindings.ts:553-573`, `packages/void/src/runtime/image/generate/browser-run/index.ts:14-45`, `docs/reference/config.md:133`). On Void platform projects in `vp dev`, only `void/image`'s `browserRunRenderer` checks `__VOID_BROWSER_REMOTE === '1'`; direct `env.BROWSER.quickAction()` calls stay on local Miniflare Chromium.
    - **Fix:** Either proxy `env.BROWSER` via a dev shim on Void platform projects or document the `void/image`-only limitation accurately in `docs/reference/config.md`.

19. [ ] **Route-only prerender builds execute unrelated page/SSR `getPrerenderPaths()`, and managed deploys run path discovery twice**
    - **Refs:** `REVIEW-ASTRA-1 #8`
    - **Verified:** Confirmed (`packages/void/src/router/compile.ts:976-1040`, `packages/void/src/prerender.ts:608-610`, `packages/void/src/cli/deploy-managed-full.ts:171-197,341-365`). `__voidCollectPrerenderPaths` unconditionally executes all dynamic page and SSR `getPrerenderPaths()` even when `prerenderStaticPages: false` (`output: "server"`), discarding `paths` afterwards; and managed deploys invoke `collectPrerenderPaths()` a second time for ISR warming, re-executing dynamic route `getPrerenderPaths()` and discarding `routes`.
    - **Fix:** Pass a scope payload (e.g. `{ pages: boolean, routes: boolean }`) to `POST /__void/prerender-paths` so route-only builds skip page discovery and ISR warming skips route discovery (or reuse `result.paths` in `deploy-managed-full.ts`).

20. [ ] **Prerendered static pages (`output: "static"`) do not use remote Browser Run concurrency (`12`) or `runner.throttle`**
    - **Refs:** `REVIEW-NEON-1 #5`
    - **Verified:** Confirmed (`packages/void/src/prerender.ts:619-631`, `packages/void/src/prerender-render.ts:201-255`). `renderPrerenderPaths()` hardcodes concurrency `4` and accepts no `concurrency` or `throttle` option, so static pages using Browser Run do not start at concurrency `12` in remote mode and do not exit extra worker loops on `429` per §4.5/§4.7.
    - **Fix:** Pass `concurrency: runner.routeConcurrency` (bounded by collision checks) and `throttle: runner.throttle` to `renderPrerenderPaths()`.

21. [ ] **Legacy `cloudflare.browser.remote: true` is not overridden by `browser.remote` / `VOID_BROWSER_REMOTE` in `vp dev` on non-Cloudflare destinations**
    - **Refs:** `REVIEW-NEON-1 #6`
    - **Verified:** Confirmed (`packages/void/src/plugin-worker-bindings.ts:283-293`). The `else if (!useRemoteBrowserInDev && resolvedBrowserRemote === true)` branch setting `remote: false` is nested inside `&& directCloudflareDestination`, leaving `remote: true` active on unsaved or Void-linked projects even when `browser.remote: "never"` or `VOID_BROWSER_REMOTE=never` is set.
    - **Fix:** Clear `remote: false` whenever `!useRemoteBrowserInDev && resolvedBrowserRemote === true` regardless of destination, gating only `remote: true` on `directCloudflareDestination`.

22. [ ] **`BrowserRunShim` omits Browser Sessions RPC methods (`launch`, `acquire`, `listSessions`, `limits`, etc.) in both remote and local modes**
    - **Refs:** `REVIEW-NEON-1 #7`
    - **Verified:** Confirmed (`packages/void/src/prerender-browser-bridge.ts:155-220`; compare `platform/packages/proxy/src/browser.ts:292-321`). Remote mode only guards `fetch()`, so RPC session methods throw opaque workerd `TypeError`s instead of the actionable `VOID_BROWSER_REMOTE=never` message; local mode wraps `LOCAL_BROWSER` without forwarding those RPC methods, breaking local prerendering code that uses them.
    - **Fix:** Throw the actionable remote-mode error for those RPC methods in remote mode and forward them to `this.env.LOCAL_BROWSER` in local mode.

23. [ ] **API-only Node/Bun/Deno apps leave stale prerendered route artifacts on disk after the last route opts out**
    - **Refs:** `REVIEW-ASTRA-1 #9`
    - **Verified:** Confirmed (`packages/void/src/plugin-prerender.ts:37-41`, `packages/void/src/plugin-node-target.ts:218-244`). API-only Node builds only emit `dist/ssr` and never clear `dist/client/`; when the last route removes `prerender = true`, `prerenderPlugin` returns early without calling `cleanPrerenderedRoutesOutput(clientDir)`.
    - **Fix:** Call `cleanPrerenderedRoutesOutput(join(resolveDistDir(root), 'client'))` when `prerenderPlugin` sees `!hasRoutes` (cheap filesystem cleanup, no runner boot).

24. [ ] **Remote asset URL extraction for the disk cache misses `srcset`, `addStyleTag[].content`, CSS `@import`, and unquoted HTML attributes**
    - **Refs:** `REVIEW-ASTRA-1 #10`, `REVIEW-FABLE-1 #12`
    - **Verified:** Confirmed (`packages/void/src/prerender-browser-cache.ts:48-49,98-144`). Renders referencing external assets via `srcset`, inline `addStyleTag[].content` (`url(...)`/`@import`), `@import "https://..."`, or unquoted `src=https://...` record `remoteAssets: []` and are cached indefinitely without revalidation.
    - **Fix:** Extract `http(s)://` URLs from `srcset` attributes, unquoted `src`/`href` attributes, CSS `@import`, and `addStyleTag[].content`.

25. [ ] **Concurrent / non-atomic writes to shared content-addressed route files and Browser Run disk cache**
    - **Refs:** `REVIEW-FABLE-1 #12`, `REVIEW-NEON-1 #8`
    - **Verified:** Confirmed (`packages/void/src/prerender-render.ts:421`, `packages/void/src/prerender-browser-cache.ts:313,361-362`). Concurrent workers emitting identical SHA-256 route bytes race on `writeFileSync(join(clientDir, file), bytes)`, and `PrerenderBrowserCache` writes `.bin`/`.json` non-atomically without temp+rename (even though `shared/atomic-write.ts` already exists).
    - **Fix:** Deduplicate digest writes in `renderPrerenderRoutes()` and use `writeFileAtomic` (`binPath` before `metaPath`) in `PrerenderBrowserCache`.

26. [ ] **Browser Run backend is resolved eagerly in `createCloudflarePrerenderRunner` (including during `collectPrerenderPaths()` and builds that never invoke Browser Run)**
    - **Refs:** `REVIEW-FABLE-1 #10`, `REVIEW-NEON-1 #2` *(specifically for `collectPrerenderPaths()`)*
    - **Verified:** Confirmed (`packages/void/src/prerender.ts:472-526,578-587`). Any runner startup on an app with a `BROWSER` binding spawns `cf auth token` or prints the local-Chromium fallback warning up front — even during path-only `collectPrerenderPaths()` or when prerendered routes/pages never call `BROWSER`.
    - **Fix:** Skip Browser Run shim/backend setup during `collectPrerenderPaths()`, and resolve the remote Browser Run backend lazily on first `quickAction` (or defer warnings until actually invoked).

### Low — Cache Hygiene, Runtime Polish, Proxy, Diagnostics, Docs & Tests

27. [ ] **Browser Run disk cache is never pruned, and `playground/prerender`'s OG card embeds `new Date().toISOString()` so it never cache-hits**
    - **Refs:** `REVIEW-FABLE-1 #12`
    - **Verified:** Confirmed (`packages/void/src/prerender-browser-cache.ts`, `playground/prerender/routes/og/[slug].tsx:19-26`). Embedding `renderedAt` in the playground OG card HTML changes the cache key on every build, causing 0% cache hits and unbounded growth of `.void/cache/browser-run/`.
    - **Fix:** Keep the timestamp in the `X-Rendered-At` response header rather than inside the rendered card HTML (or make it deterministic per post), and consider simple LRU/age-based pruning for `.void/cache/browser-run/`.

28. [x] **Uncanceled non-`ok` `ASSETS` response bodies in `prerender-route.ts`**
    - **Refs:** `REVIEW-NEON-1 #9`
    - **Verified:** Confirmed (`packages/void/src/runtime/routing/prerender-route.ts:65-67,106-118`). Non-`ok` responses from `ASSETS.fetch` for both the manifest and individual asset entries are dropped without calling `body?.cancel()`.
    - **Fix:** Cancel `response.body` when `!response.ok` and `asset.body` when `!asset.ok` before falling through.

29. [ ] **Missing manifest is refetched on every flagged-route request, and `_void/prerendered.json` is pretty-printed**
    - **Refs:** `REVIEW-FABLE-1 #13`
    - **Verified:** Confirmed (`packages/void/src/runtime/routing/prerender-route.ts:52-79`, `packages/void/src/prerender-render.ts:449`). Every flagged-route request re-fetches `/_void/prerendered.json` if it is missing (`404`), and `JSON.stringify(sortedManifest, null, 2)` adds indentation overhead for large manifests.
    - **Fix:** Emit compact JSON (`JSON.stringify(sortedManifest)`), and optionally cache a verified `404` as an empty manifest (while still never caching rejected/transient/in-flight errors per Invariant #5).

30. [ ] **Platform proxy `/browser/quick-action` 5s body deadline (unretried `408`) and broad tenant proxy-token reachability**
    - **Refs:** `REVIEW-FABLE-1 #17`
    - **Verified:** Confirmed (`platform/packages/proxy/src/request-body.ts:4,26`, `platform/packages/proxy/src/index.ts:243-261,322`, `platform/packages/proxy/src/browser.ts:191`). `REQUEST_BODY_DEADLINE_MS` is 5s for up to 8 MiB JSON payloads and `prerender-browser-bridge.ts` does not retry `408`; additionally, any deployed tenant holding `__VOID_PROXY` + `aiToken` can call `/browser/quick-action` (it is authenticated to `projectId`, rate-limited, and metered, but lacks a `proxyCapabilityEnabled` gate unlike `/ai/*` and `/email/*` — confirm this is intended).

31. [ ] **Live Cloudflare API contract not end-to-end verified, and 403 error hint uses legacy permission name `Browser Rendering: Edit`**
    - **Refs:** `REVIEW-FABLE-1 #14`
    - **Verified:** Partially confirmed (`packages/void/src/prerender-browser-bridge.ts:86,286-287`). Cross-checking against Cloudflare's current Browser Run docs and installed `cf` v1.0.0-rc.7 confirms:
      - Cloudflare's current API token permission label is **`Browser Run - Edit`** (formerly `Browser Rendering: Edit`) — update the 403 hint to name the current label (or both).
      - All coverage is mocked; a live Cloudflare smoke check has not been verified.
      - *(Nuance on the other two concerns in `REVIEW-FABLE-1 #14`: installed `cf` v1.0.0-rc.7 itself calls `/accounts/{id}/browser-rendering/{action}` and requests `browser:read,browser:write` in its default OAuth scopes, so those two paths match `cf` — though older adopted OAuth sessions may still lack the scope.)*

32. [ ] **Failing prerendered routes in `output: "static"` are reported as `"N page(s) failed to prerender"`**
    - **Refs:** `REVIEW-ASTRA-1 (Minor)`, `REVIEW-FABLE-1 #18`, `REVIEW-NEON-1 #10`
    - **Verified:** Confirmed (`packages/void/src/plugin-prerender.ts:79`, `packages/void/src/cli/deploy-cloudflare-build.ts:275`, `packages/void/src/cli/deploy-cloudflare-static.ts:502`, `packages/void/src/cli/deploy-managed-full.ts:195`). Passing `isStatic ? 'page' : 'route'` (or hardcoded `'page'`) mislabels route failures in `output: "static"` apps.
    - **Fix:** Pass `'path'` when both pages and routes ran, or assert page and route failures separately with `'page'` / `'route'`.

33. [ ] **Duplicate scanner warning when `prerender` is non-literal/re-exported alongside `getPrerenderPaths()`**
    - **Refs:** `REVIEW-NEON-1 #10`
    - **Verified:** Confirmed (`packages/void/src/router/scan.ts:114-118`, `packages/void/src/router/detect-exports.ts:115-130`). Both the ignored-`prerender` warning and the "exports `getPrerenderPaths()` without `export const prerender = true`" warning fire for the same file.
    - **Fix:** Suppress the missing-`prerender` warning when `detected.warnings` already reported an invalid/unreadable `prerender` export.

34. [ ] **`detectRouteExports()` does not warn on `export * from '...'` (`settings.exportsAll`), unlike `pages/scan.ts`**
    - **Refs:** `REVIEW-ASTRA-1 (Minor)`
    - **Verified:** Confirmed (`packages/void/src/router/detect-exports.ts:114-131` vs `packages/void/src/pages/scan.ts:153-160`). *(Nuance: warning unconditionally on `export * from` in every route file could produce false-positive noise for ordinary routes not intending to prerender; only warn if `hasGetPrerenderPaths` is present or handle carefully.)*

35. [ ] **`compile.ts:1026` hardcodes `` `routes/${route.filePath}` `` in `buildPrerenderPath` error labels instead of configured `routesDir`**
    - **Refs:** `REVIEW-NEON-1 #10`
    - **Verified:** Confirmed (`packages/void/src/router/compile.ts:1026` vs `pagesDirRelative` on line 986).
    - **Fix:** Compute the relative `routesDir` path like `pagesDirRelative`.

36. [ ] **Redundant full `dist/client` copy in `plugin-prerender.ts` / `deploy-cloudflare-build.ts` and static-site Worker trade-off**
    - **Refs:** `REVIEW-FABLE-1 #18`
    - **Verified:** Confirmed (`packages/void/src/plugin-prerender.ts:108-115`, `packages/void/src/cli/deploy-cloudflare-build.ts:277-281`, `packages/void/src/cli/deploy-managed-full.ts:284-291`, `packages/void/src/cli/deploy-cloudflare-static.ts:285`). `cpSync(clientDir, assets, { recursive: true })` re-copies all of `dist/client` just to add `_void/prerendered*` (could copy only the newly written paths); and adding even a single prerendered route (e.g. `routes/sitemap.xml.ts`) sets `hasRoutes = true`, moving a static Pages site off the Worker-less static deploy path (an architectural consequence of serving prerendered routes via manifest + Worker header replay).

37. [ ] **Documentation and agent skill gaps (`SKILL.md` not updated; docs omit build-time local bindings behavior)**
    - **Refs:** `REVIEW-FABLE-1 #15`
    - **Verified:** Confirmed (`packages/void/skills/void/` has no mention of route prerendering, `browser.remote`, or `RouteParams`; `docs/guide/edge/prerendering.md` omits that build-time route renders run against local bindings by default unless `remote: true` / `VOID_REMOTE=1` is set).

38. [ ] **Broken/flaky existing tests: tautological throttle assertion and ambient Cloudflare credentials in integration test**
    - **Refs:** `REVIEW-FABLE-1 #16`
    - **Verified:** Confirmed (`packages/void/test/unit/prerender-routes.test.ts:334-366` sets `concurrency: 4` and asserts `expect(maxActiveAfterThrottle).toBeLessThanOrEqual(4)`, which can never fail; `packages/void/test/integration/prerender-routes.test.ts:334-342` builds `playground/prerender` inheriting `process.env` without pinning `VOID_BROWSER_REMOTE: 'never'`, risking live Cloudflare calls when ambient creds exist). *(Nuance: the no-flagged-routes test at line 309 does not start Browser Run, so only the `playground/prerender` test is affected by ambient credentials.)*

39. [ ] **Missing regression and compile-time type-test coverage**
    - **Refs:** `REVIEW-ASTRA-1 (Minor)`, `REVIEW-FABLE-1 #16`, `REVIEW-NEON-1 (Test Coverage Gaps)`
    - **Verified:** Confirmed across `packages/void/test/`. Key missing coverage:
      - Real `expectTypeOf` / `@ts-expect-error` compile-time tests for `RouteParams<P>` (only `.d.ts` substring checks exist today).
      - Real Miniflare `302 → 200` redirect rejection, `defineHandler(mw, handler)` middleware execution on prerender hits, blocking public `/_void/prerendered*` fetches, and Node target with `pages/` (single prerender pass).
      - `plugin-browser-config.test.ts`: `browser.remote` in `vp dev` (Cloudflare vs. Void, legacy `cloudflare.browser.remote` override, and Invariant #4 `void/ai` isolation).
      - Parent-CLI deploy flows (`resolveCloudflareBrowserPrerenderAuth`, `deploy-cloudflare-build.ts`, `deploy-cloudflare-static.ts`, `deploy-managed-full.ts` + `void deploy --platform void` from a Cloudflare-linked project + ISR cache-warming exclusion).
      - Targeted unit cases: `routing.trailingSlash: true`, `middleware/` + auth + edge rules on prerender hits, defensive manifest parsing (malformed JSON, prototype keys, failed-load non-caching), `scanRoutes()` warnings, `srcset`/`addStyleTag[].content`/`@import` cache invalidation, and bridge edge cases (`401`, OAuth `403`, `Retry-After`, concurrent `429` serialization, `BrowserRunShim` `501`/RPC, compressed upstream bodies).
