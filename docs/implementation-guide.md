# Implementation Guide

This guide explains how to use each public method in Runtime Module Composition. The package is split into a framework-agnostic core plus Vite and React adapters.

## Core Methods

Import from either the root package or the core subpath:

```ts
import {
  createExternalMatcher,
  createImportMap,
  defineManifest,
  importModule,
  listExternalSpecifiers,
  resolveRoute,
  unwrapDefault,
  validateManifest,
} from "@rmc-toolkit/core";
```

The root import also targets core:

```ts
import { defineManifest, createImportMap } from "@rmc-toolkit/core";
```

### `defineManifest(manifest)`

Use `defineManifest()` to declare the composition contract for a host application. It preserves the exact TypeScript shape of your manifest while ensuring it satisfies `RuntimeCompositionManifest`.

```ts
import { defineManifest } from "@rmc-toolkit/core";

export const manifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
  externalDeps: [{ name: "react", version: "19.2.7" }],
  environments: {
    development: {
      sliceOrigins: {
        search: "http://localhost:5174",
      },
    },
  },
});
```

Implementation notes:

- `namespace` is the bare module namespace owned by your composed application.
- `assetsOrigin` is the production asset host for conventionally resolved slice modules.
- `externalDepsOrigin` is the base URL for `externalDeps` entries: `{ name: "react", version: "19.2.7" }` becomes `"@esm.sh/react": "https://esm.sh/react@19.2.7"`. It is a single top-level value; it cannot be set per environment.
- Only pinned third-party specifiers are external: `externalDeps` entries and `exactImports` keys. There is no catch-all for the `@esm.sh/` prefix, so importing an unpinned `@esm.sh/x` fails the build rather than loading an unversioned copy at runtime.
- `entryFile` defaults to `index.mjs`, so `/search/routes` resolves to `@acme/search/index.mjs`.
- `environments.development.sliceOrigins` lets local development map one slice prefix to a dev server.
- `routeOverrides` and `sliceOverrides` are optional escape hatches for nonstandard cases.

### `createImportMap(manifest, options)`

Use `createImportMap()` when the host needs a browser import map generated from the manifest.

```ts
import { createImportMap } from "@rmc-toolkit/core";
import { manifest } from "./runtime-composition.manifest";

const importMap = createImportMap(manifest, {
  environment: "development",
});

const importMapScript = `<script type="importmap">${JSON.stringify(importMap)}</script>`;
const html = templateHtml.replace("<!-- runtime import map -->", importMapScript);
```

Implementation notes:

- Import maps must be present in the initial HTML before any dependent module scripts execute.
- Do not add the import map after app startup with DOM APIs such as `document.head.append()`.
- In Vite projects, prefer `runtimeComposition()` or `includeRuntimeImportMap()` so the HTML is transformed before the browser receives it.
- Production slice URLs resolve through the namespace prefix, such as `@acme/` to `https://assets.example.com/`.
- Each pinned external dependency gets its own exact entry under `externalDepsPrefix` (default `@esm.sh/`). The prefix itself is not mapped, so unpinned specifiers have no entry.
- Environment `assetsOrigin` and `sliceOrigins` override production origins for local development or preview deployments.
- `sliceOrigins` adds more specific import-map prefixes, such as `@acme/search/` to `http://localhost:5174/`.
- Non-Vite build systems should generate the import-map script during their HTML build step.

### `resolveRoute(manifest, path)`

Use `resolveRoute()` in the host shell to map the current URL to the slice that owns it.

```ts
import { resolveRoute } from "@rmc-toolkit/core";
import { manifest } from "./runtime-composition.manifest";

const match = resolveRoute(manifest, window.location.pathname);

if (match) {
  await import(/* @vite-ignore */ match.specifier);
}
```

Implementation notes:

- By default, the first URL segment becomes the slice name.
- `/search/routes` resolves to `@acme/search/index.mjs` when `entryFile` is not customized.
- Explicit `routeOverrides` entries beat convention-based resolution.
- Return value is `null` for `/` unless a route override is configured.

### `listExternalSpecifiers(manifest)`

Use `listExternalSpecifiers()` when you need a concrete list of import-map-owned specifiers. `listPinnedSpecifiers()` returns just the pinned exact specifiers, and `listOwnedExternalPackages()` the third-party package names the manifest owns (`react` for `@esm.sh/react`).

```ts
import { listExternalSpecifiers } from "@rmc-toolkit/core";

const externals = listExternalSpecifiers(manifest);
```

Implementation notes:

- The namespace prefix, such as `@acme/`, is external by default.
- Each `externalDeps` entry is listed as its prefixed specifier, such as `@esm.sh/react`. The `@esm.sh/` prefix itself is not listed.
- Explicit `exactImports` dependencies and `sliceOverrides` are also external by default when configured.
- Set `external: false` on an explicit `exactImports` entry or `sliceOverrides` entry to exclude it from the list.
- Build adapters use this indirectly through `createExternalMatcher()`.

### `createExternalMatcher(manifest, options)`

Use `createExternalMatcher()` to create a Rollup/Rolldown/Vite-compatible `external` function from the manifest.

```ts
import { createExternalMatcher } from "@rmc-toolkit/core";

const isExternal = createExternalMatcher(manifest);

export default {
  build: {
    rollupOptions: {
      external: isExternal,
    },
  },
};
```

Implementation notes:

- Any specifier under the manifest namespace, such as `@acme/search/index.mjs`, is matched.
- Pinned specifiers are matched: `externalDeps` entries (`@esm.sh/react`), `exactImports` keys and `sliceOverrides` specifiers.
- This keeps import-map-owned modules out of slice bundles.
- It validates the manifest when created and throws on error-level diagnostics. Pass `{ validate: false }` if you validate elsewhere.
- When the bundler passes an importer (Rollup and Rolldown do), it fails the build on imports from your own files that would bundle or mis-resolve an owned package:

  | Import | Error tells you to |
  |---|---|
  | `"react"` when `@esm.sh/react` is pinned | import `"@esm.sh/react"` instead |
  | `"@esm.sh/react-dom/client"` when it isn't pinned | add `{ name: "react-dom/client", version }` to `externalDeps` |
  | `"react/jsx-runtime"`, added by the JSX compiler, when it isn't pinned | add `react/jsx-runtime` and `react/jsx-dev-runtime` as `exactImports` keys |

  Every message also says not to install the package from npm, which would bundle a second copy. Imports from `node_modules` are not checked. Pass `{ bundledImports: "off" }` to disable the check.
- The check uses the `@esm.sh/` prefix (or `externalDepsPrefix`) to know which packages are owned, whether or not `externalDepsOrigin` is set, so manifests that pin through `exactImports` alone are covered.
- `classifyBundledImport(manifest, source)` exposes the same check for other tooling.

### `importModule(specifier, importer)`

Use `importModule()` to dynamically load a module by specifier. It has no opinion about what the module exports — it's a thin, injectable wrapper around dynamic `import()`.

```ts
import { importModule } from "@rmc-toolkit/core";

const namespace = await importModule("@acme/search/index.mjs");
```

Implementation notes:

- The default importer calls native dynamic `import()`.
- Pass a custom `importer` in tests, or in hosts that need custom loading behavior.
- Returns the raw module namespace, unmodified — this is deliberate, since some consumers (e.g. `React.lazy()`) need the namespace as-is, not unwrapped.
- React users usually use `DynamicModuleBoundary()` instead, which already uses `importModule()` internally.

### `unwrapDefault(moduleNamespace)`

Use `unwrapDefault()` when you have a module namespace from `importModule()` (or `import()`) and want its default export, if any.

```ts
import { importModule, unwrapDefault } from "@rmc-toolkit/core";

const namespace = await importModule("@acme/search/index.mjs");
const exported = unwrapDefault(namespace);
```

Implementation notes:

- Returns `namespace.default` if the namespace has a `default` export, otherwise returns the namespace itself.
- Does not validate or assume any particular shape for the result — pair it with your own convention. `RuntimeModule` (`{ mount(target, context), unmount?() }`) is one such convention a host can choose to require, but it isn't enforced here.
- Useful for hosts using the optional DOM `mount()` convention; not needed for React's `DynamicModuleBoundary()`, which needs the un-unwrapped namespace for `React.lazy()`.

### `validateManifest(manifest)`

Use `validateManifest()` in CI, tests, or startup diagnostics to catch manifest drift early.

```ts
import { validateManifest } from "@rmc-toolkit/core";

const diagnostics = validateManifest(manifest);
const errors = diagnostics.filter((item) => item.level === "error");

if (errors.length > 0) {
  throw new Error(errors.map((item) => item.message).join("\n"));
}
```

Implementation notes:

- Invalid `assetsOrigin` values are errors.
- Invalid `externalDepsOrigin` values are errors.
- A non-empty `externalDeps` with no `externalDepsOrigin` is an error (`external-deps-origin-missing`).
- Namespace, external dependency prefix, route override, and slice override mismatches are warnings.
- Slice override entries that do not look like ESM assets are warnings unless they are absolute URLs.
- `createExternalMatcher()` and the Vite plugins run this automatically and fail on errors, so every build validates. Calling it in a manifest unit test still gives faster feedback.

### URL Helpers

The core also exports small URL helpers used internally by import-map generation:

```ts
import {
  joinUrl,
  trimLeadingSlash,
  trimTrailingSlash,
} from "@rmc-toolkit/core";
```

Implementation notes:

- These are intentionally tiny utilities.
- Use them when writing deployment adapters that need to resolve asset URLs consistently with core.

## Vite Adapter Methods

Import from the Vite subpath:

```ts
import {
  createRollupExternal,
  externalizeRuntimeComposition,
  includeRuntimeImportMap,
  runtimeComposition,
} from "@rmc-toolkit/vite";
```

### `runtimeComposition(options)`

Use `runtimeComposition()` for local development in a Vite host or shell. It returns both required plugins: import-map HTML generation and dependency externalization.

```ts
import { defineConfig } from "vite";
import { runtimeComposition } from "@rmc-toolkit/vite";
import { manifest } from "./runtime-composition.manifest";

export default defineConfig({
  plugins: [
    ...runtimeComposition({
      manifest,
      environment: "development",
    }),
  ],
});
```

Implementation notes:

- Use this as the default Vite integration.
- Set `environment: "development"` for local dev-server slice URLs.
- Set `includeImportMap: false` if your HTML already includes an import map before module scripts.
- Set `externalize: false` only when intentionally bundling mapped dependencies.
- Both plugins validate the manifest in `configResolved`: errors stop `vite build` and `vite dev`, and warnings are logged once.
- The bundled-import check is off by default, so host code can import its own framework. Pass `bundledImports: "error"` to turn it on.
- A Module Boundary host (one that renders slices with `createDynamicModuleBoundary`) must pass `ownedPackages: "share"`, so it and its slices use one React. See `externalizeRuntimeComposition` below.

### `includeRuntimeImportMap(options)`

Use `includeRuntimeImportMap()` when you only want Vite to generate HTML that includes the import map.

```ts
import { includeRuntimeImportMap } from "@rmc-toolkit/vite";

export default defineConfig({
  plugins: [
    includeRuntimeImportMap({
      manifest,
      environment: "development",
    }),
  ],
});
```

Implementation notes:

- Adds a `<script type="importmap" data-runtime-module-composition>` tag.
- Replaces an existing Runtime Module Composition import map if one already exists.
- Runs as a Vite HTML transform before the browser receives `index.html`.
- Does not add an import map after app startup.
- Does not externalize imports by itself.

### `externalizeRuntimeComposition(options)`

Use `externalizeRuntimeComposition()` when you only want Vite to preserve import-map-owned specifiers.

```ts
import { externalizeRuntimeComposition } from "@rmc-toolkit/vite";

export default defineConfig({
  plugins: [
    externalizeRuntimeComposition({
      manifest,
    }),
  ],
});
```

Implementation notes:

- Prevents Vite from optimizing or rewriting mapped specifiers during local dev.
- Returns external IDs for manifest-owned imports.
- Pair with an import map that is already present in the initial HTML.
- With `bundledImports: "error"`, reports the same bundled-import errors as `createExternalMatcher()` in both `vite build` and `vite dev`, including JSX runtime imports the compiler adds. It's off by default here because a host may bundle its own React or Vue (an Independent Mount host does). Turn it on for a slice's dev server.
- `ownedPackages` decides how bare imports of manifest-owned packages (`"react"`, `"react-dom/client"`, `"react/jsx-runtime"`) resolve, from the consumer's files and `node_modules` alike:
  - `"bundle"` (default): resolved from `node_modules` and bundled. Right for an Independent Mount host, whose slices mount their own roots.
  - `"share"`: rewritten to the pinned specifier (`"@esm.sh/react"`) and left external; in `vite dev`, resolved to its import-map URL. The host, its dependencies and its slices then share one instance. A bare import whose prefixed form isn't pinned fails the build with the importer and the `externalDeps` entry to add.
- Under `"bundle"`, a host file that imports `createDynamicModuleBoundary` from `@rmc-toolkit/react` fails the build: that boundary renders slices inside the host's React tree, so it needs `"share"`. (Use `createInjectedModuleBoundary` if the host must bundle its own React.)
- Owned packages never reach Vite's dependency optimizer under `"share"`, so `optimizeDeps.noDiscovery` (set by this plugin) doesn't leave them as unbundled CommonJS in dev.

### `createRollupExternal(manifest, options)`

Use `createRollupExternal()` in production library builds for slice modules.

```ts
import { createRollupExternal } from "@rmc-toolkit/vite";
import { manifest } from "./runtime-composition.manifest";

export default defineConfig({
  build: {
    lib: {
      entry: ["src/index.tsx"],
      formats: ["es"],
      fileName: () => "index.mjs",
    },
    rollupOptions: {
      external: createRollupExternal(manifest),
    },
  },
});
```

Implementation notes:

- Use this in slice builds so import-map-owned dependencies are not bundled.
- The predicate is generated from the same manifest that creates the import map.
- This is the main mechanism that prevents import-map/build-rule drift.
- It is `createExternalMatcher()`, so it validates the manifest and fails the build on bundled or unpinned imports. It accepts the same `validate` and `bundledImports` options.
- Works as `rollupOptions.external` on Vite 7 (Rollup) and as `rollupOptions.external` or `rolldownOptions.external` on Vite 8 (Rolldown).

## React Adapter Methods

Import from the React subpath:

```tsx
import { DynamicModuleBoundary } from "@rmc-toolkit/react";
```

### `DynamicModuleBoundary(props)`

Use `DynamicModuleBoundary()` inside a React host when a route resolves to a React slice module.

```tsx
import { resolveRoute } from "@rmc-toolkit/core";
import { DynamicModuleBoundary } from "@rmc-toolkit/react";
import { manifest } from "./runtime-composition.manifest";

export function RouteSlot() {
  const match = resolveRoute(manifest, window.location.pathname);

  if (!match) {
    return null;
  }

  return (
    <DynamicModuleBoundary
      specifier={match.specifier}
      context={{ route: match, manifest }}
      fallback={<div>Loading...</div>}
      errorFallback={<div>Unable to load this section.</div>}
    />
  );
}
```

Implementation notes:

- The slice module should default export a React component.
- The component receives `{ context }` when context is provided.
- The adapter uses `React.lazy()` and `React.Suspense`.
- `errorFallback` is rendered if the dynamic import or render fails.
- Pass a custom `importer` for tests or advanced loading behavior.
- This adapter does not use iframes; it renders the loaded component inside the host React tree.

## Recommended Implementation Order

1. Define the manifest with `defineManifest()`.
2. Validate it with `validateManifest()` in tests or CI. Builds also validate it automatically.
3. Generate the browser import map with `createImportMap()` or Vite `runtimeComposition()`.
4. Use `createRollupExternal()` in slice production builds.
5. Resolve routes with `resolveRoute()` in the host shell.
6. Load the resolved slice with a framework adapter, such as `DynamicModuleBoundary()`, or directly via `importModule()` and `unwrapDefault()` using whatever convention your host chooses (e.g. the optional `RuntimeModule.mount()` contract).
