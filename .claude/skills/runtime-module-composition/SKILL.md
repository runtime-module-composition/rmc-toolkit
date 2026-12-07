---
name: runtime-module-composition
description: Use when working in the rmc-toolkit packages (@rmc-toolkit/core, /vite, /react, /vue) or a microfrontend app that consumes them — building, wiring, or debugging import-map-based ESM module composition, manifests, slices, hosts, dependency externalization, esm.sh shared singletons, or JSX-runtime resolution.
---

# Runtime Module Composition (rmc-toolkit)

## Overview

RMC composes microfrontends from independently-built ESM modules using **native browser import maps** and dynamic `import()` — no bundler-level federation, no iframes. A single **manifest** declares origins, the owned namespace, and shared external dependencies; from it the toolkit generates the import map, the build-time externals predicate, and route resolution. The whole design keeps import-map generation and slice-build externalization derived from the *same manifest* so they cannot drift.

**Core principle:** the manifest is the single source of truth **and** a trust boundary. Every URL in it becomes an import-map entry or a dynamic `import()` target in the browser — treat it as executable code, never build it from untrusted input, and enforce origins with CSP in production. (`validateManifest` is a linter, not a security boundary.)

## Packages

| Package | Role |
|---|---|
| `@rmc-toolkit/core` | Framework-agnostic: manifest, import-map generation, route resolution, externals matcher, dynamic loader, validation, host observable. |
| `@rmc-toolkit/vite` | Vite/Rollup adapters: import-map HTML injection + dependency externalization for dev and library builds. |
| `@rmc-toolkit/react` | React boundary factories for rendering dynamically-imported slice components. |
| `@rmc-toolkit/vue` | Vue equivalents. |

Monorepo: npm workspaces under `packages/*` and `examples/*`. Build `npm run build` (`tsc -b`), test `npm test` (vitest), types `npm run typecheck`.

## Critical invariants and gotchas (the judgment calls)

**1. Trust the source over `docs/implementation-guide.md`.** The guide is written against an older React surface (a directly-exported `DynamicModuleBoundary`). The React package now exports **factory functions** instead — verify names in `packages/*/src/index.ts` before relying on the guide.

**2. React (and every shared dep) must be ONE singleton, resolved through the import map.** Import React as the convention specifier `@esm.sh/react`, never a bare `react` you'd bundle. The React/Vue adapters are **factories that take the host's already-resolved framework instance** so the package never pulls in a second, conflicting copy:
```ts
import React from "@esm.sh/react";
import { createDynamicModuleBoundary } from "@rmc-toolkit/react";
export const { DynamicModuleBoundary } = createDynamicModuleBoundary(React);
```
Factories: `createDynamicModuleBoundary(React)` (slice = default-exported component), `createInjectedModuleBoundary(React, extraDeps)` (slice default-exports a `deps => Component` factory), `createReactAdapter(React)` (`useRuntimeHost` for `mount()`/`unmount()` slices). Adapter files are deliberately `.ts` not `.tsx` — JSX would auto-inject a `react/jsx-runtime` import that bypasses the injected instance; they use `React.createElement` instead. Don't "fix" that.

**3. The import map must be in the initial HTML before ANY module script runs.** The HTML "import maps allowed" flag flips off permanently the moment the first `type="module"` / modulepreload is fetched. Never inject the map at runtime via `document.head.append()`. In Vite use `runtimeComposition()` / `includeRuntimeImportMap()` (a `transformIndexHtml` hook); `includeHostedImportMap()` handles the trickier hosted-script-ordering case in dev.

**4. Slice builds must externalize import-map-owned specifiers.** Use `createRollupExternal(manifest)` as `build.rollupOptions.external` so React/JSX-runtime/shared deps and `@namespace/*` are left as bare specifiers for the browser's import map — not bundled. This is the main anti-drift mechanism.

**5. JSX strategy differs by module kind.** A host that shares the externalized React singleton uses the **classic** transform (`jsx: "transform"`, `jsxFactory: "React.createElement"`) so React must be in scope. Component libraries compiled with the **automatic** runtime emit `import … from "react/jsx-runtime"` — those bare specifiers must be `exactImports` entries in the manifest (and thus externalized).

**6. The host must BUNDLE the shared manifest package, even though it shares the owned namespace.** A manifest published as an `@<ns>/runtime-manifest` package has no deployed module counterpart — it exists only at build time. Exclude it explicitly from the externals predicate (wrap `createRollupExternal` so it returns `false` for the manifest package specifier), or the host will emit a bare import to a module that isn't served.

## API quick reference

Full per-method docs: `docs/implementation-guide.md` (verify names against `src/` per gotcha #1).

- **core:** `defineManifest`, `createImportMap`, `resolveRoute`, `listExternalSpecifiers`, `createExternalMatcher`, `importModule`, `unwrapDefault`, `validateManifest`, `createImportMapBootstrapScript`, `resolveImportMapSpecifier`, `createRuntimeHostObservable`, URL helpers (`joinUrl`, `trimLeadingSlash`, `trimTrailingSlash`).
- **vite:** `runtimeComposition` (default: externalize + inject map), `includeRuntimeImportMap`, `externalizeRuntimeComposition`, `createRollupExternal`, `includeHostedImportMap` / `buildLocalImportMapScript`, `defineSliceBuild`.
- **react:** `createDynamicModuleBoundary`, `createInjectedModuleBoundary`, `createReactAdapter`.
- **vue:** `createVueAdapter`, `createInjectedModuleBoundary`.

Manifest fields: `namespace`, `assetsOrigin`, `externalDepsOrigin`, `externalDeps` (+ `defaultPeerDeps`, per-entry `peerDeps`), `exactImports`, `environments.<env>.sliceOrigins`, escape hatches `routeOverrides` / `sliceOverrides`. `entryFile` defaults to `index.mjs`, so `/ordering` → `@ns/ordering/index.mjs`.

## Consuming-app topology

A typical composition splits into independently-built modules that all pin the same `@rmc-toolkit/*` version:
- **manifest package** — the one shared manifest (`@<ns>/runtime-manifest`) every module imports; bundled by the host (gotcha #6), never deployed as a module.
- **host** — the SPA shell: `resolveRoute(manifest, location.pathname)`, renders the root route, and loads slices via a boundary from the framework adapter.
- **shared component module** — common UI (`@<ns>/ux` or similar) imported directly by the host and slices.
- **slices** — one deployed ESM module per feature route (`@<ns>/<slice>/index.mjs`).
- **static shell** — the CSS/image origin that boots the host.

A common local-dev pattern builds every module and serves them from **one** origin with the import map rewritten to localhost (no CORS, no deploy) — a production-like build+serve rather than per-app HMR, so re-run after changes. External deps (React, JSX runtime) still load from the `externalDepsOrigin` (e.g. esm.sh), which needs network access.

## Common mistakes

- Editing `docs/implementation-guide.md` names into code without checking `src/` — the React surface drifted (gotcha #1).
- A bare `import "react"` anywhere in a host/slice → a second React copy and broken hooks. Use `@esm.sh/react`.
- Converting a `.ts` adapter factory to `.tsx` / adding JSX → smuggles in a `react/jsx-runtime` import (gotcha #2).
- Forgetting `react/jsx-runtime` (+ `react/jsx-dev-runtime`) in `exactImports` for automatic-runtime component libraries → unresolved bare specifier at runtime.
- Externalizing the manifest package in the host build (gotcha #6) → host tries to import a module that isn't deployed.

## Editing the toolkit itself

This repo uses the Superpowers workflow: specs and plans live in `docs/superpowers/{specs,plans}/`, subagent-driven-development artifacts in `.superpowers/sdd/`. `HANDOFF.md` is historical (pre-rename `shared`/`slices`/`routes` → `exactImports`/`sliceOverrides`/`routeOverrides`) — read `README.md` + `docs/implementation-guide.md` for current intent, and `src/` for current truth. Add a test (vitest) with any behavior change; keep the import-map generation and the externals predicate derived from the same manifest so they can't diverge.
