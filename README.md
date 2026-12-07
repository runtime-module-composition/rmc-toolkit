# Runtime Module Composition

Runtime Module Composition is a small toolkit for building import-map-based microfrontends with native ESM and dynamic imports.

The project is intentionally split into a framework-agnostic core plus adapters:

- `@rmc-toolkit/core`: manifest, import map, route resolution, validation, and dynamic module loading primitives.
- `@rmc-toolkit/vite`: Vite/Rollup helpers for externalizing import-map-owned dependencies and generating HTML with import maps before module execution.
- `@rmc-toolkit/react`: React boundary for rendering dynamically imported module components.

```bash
npm install @rmc-toolkit/core @rmc-toolkit/vite @rmc-toolkit/react
```

## Vite Local Development With Import Maps

Use environment-specific origins in the manifest when a slice should resolve to a local Vite dev server during development:

```ts
// runtime-composition.manifest.ts
import { defineManifest } from "@rmc-toolkit/core";

export const manifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
  externalDeps: [
    // The shared React singleton every other entry's peerDeps pins to by
    // name. Has no peer deps of its own, so it opts out of defaultPeerDeps
    // rather than self-referencing itself.
    { name: "react", version: "19.2.7", peerDeps: false },
    // Needs the same React instance — matches defaultPeerDeps below, so no
    // peerDeps field needed here.
    { name: "react-dom/client", version: "19.2.7" },
    {
      name: "@radix-ui/themes",
      version: "3.3.0",
      // Needs both react and react-dom, which differs from defaultPeerDeps
      // — their versions are looked up from the entries above at
      // generation time, never hand-typed here.
      peerDeps: ["react", "react-dom"],
    },
  ],
  // Applied automatically to every externalDeps entry that doesn't set its
  // own peerDeps (react-dom/client, above).
  defaultPeerDeps: ["react"],
});
```

Then enable the Vite adapter in the host or local shell:

```ts
// vite.config.ts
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

The Vite adapter includes the generated import map in Vite's transformed HTML and externalizes manifest-owned specifiers so Vite does not rewrite or bundle imports that should be resolved by the browser. The import map must be present in the initial HTML before any dependent module scripts execute.

Only pinned dependencies are external: `externalDeps` entries and `exactImports` keys. In a slice's production build (`createRollupExternal()`), mistakes fail the build rather than surfacing in the browser:

- `import "react"` when the manifest owns `@esm.sh/react` → import `"@esm.sh/react"` instead.
- `import "@esm.sh/react-dom/client"` when it isn't pinned → add `{ name: "react-dom/client", version: "19.2.7" }` to `externalDeps`.
- JSX compiled to `react/jsx-runtime` when that isn't pinned → add `react/jsx-runtime` and `react/jsx-dev-runtime` as `exactImports` keys pinned to the same React version.

The host plugins don't run this check by default, because a host may bundle its own framework (an Independent Mount host does). Unpinned `@esm.sh/` imports still don't resolve there. Pass `bundledImports: "error"` to `runtimeComposition()` or `externalizeRuntimeComposition()` to get the same errors in a dev server, such as a slice's.

### Module Boundary hosts: share one React with slices

A host that renders slices inside its own React tree (`createDynamicModuleBoundary`) must use the same React instance as its slices. Pass `ownedPackages: "share"`:

```ts
...runtimeComposition({ manifest, environment: "development", ownedPackages: "share" }),
```

Bare imports of packages the manifest owns (`"react"`, `"react-dom/client"`, the JSX runtime the compiler adds) then resolve to their pinned import-map specifiers and stay external. That covers your own files and every dependency in `node_modules`, such as a UI kit that imports `"react"`, so the page loads exactly one React. Keep importing `"react"` in host source: TypeScript and `@vitejs/plugin-react` need no extra setup. A bare import whose prefixed form isn't pinned (for example `"react-dom"` when only `react-dom/client` is pinned) fails the build, naming the importing file and the `externalDeps` entry to add.

The default, `"bundle"`, bundles the host's own copy, which is right for an Independent Mount host. Under `"bundle"`, a host file that imports `createDynamicModuleBoundary` fails the build and asks for `"share"`.

### Serving modules from source on one origin

`withLocalModules(manifest, overrides)` from `@rmc-toolkit/core` returns a derived manifest in which chosen module specifiers resolve to URLs you supply, typically source files served by a single local dev server, while everything else keeps resolving as before. Pass the derived manifest to both Vite plugins, with `environment: "preview"` so the hosted import map is built for that environment:

```ts
import { manifest } from "./manifest";
import { withLocalModules } from "@rmc-toolkit/core";
import { externalizeRuntimeComposition, includeHostedImportMap } from "@rmc-toolkit/vite";

const origin = "https://local.staging.example.com:3000";
const dev = withLocalModules(manifest, {
  "@acme/search/index.mjs": `${origin}/repos/search/src/index.tsx`,
  "@acme/ui": `${origin}/repos/ui/src/index.ts`,
});

export default {
  plugins: [
    ...includeHostedImportMap({ manifest: dev, environment: "preview" }),
    externalizeRuntimeComposition({ manifest: dev, environment: "preview" }),
  ],
};
```

The override URL for a file inside the dev server's Vite root must be the root-relative URL Vite itself emits for a relative import of that file, not an `/@fs/` path, or the browser instantiates the file twice.

`includeHostedImportMap` only serves the script at `/js/importmap.js`; the host HTML must reference it with exactly this tag, which the ordering plugin finds and moves ahead of other scripts in `<head>`:

```html
<head>
  <script data-src-type="importmap" src="/js/importmap.js"></script>
</head>
```

For a single slice, `includeHostedImportMap` also accepts `localSlice: { name, port }` or `localSlice: { name, origin }` as a shortcut.

### Namespace libraries and resource hints

Declare shared libraries that live under the namespace with `libraries` instead of hand-writing their URLs into `exactImports`. Each one becomes an exact import-map entry built from the namespace, the environment's asset origin and `entryFile`:

```ts
defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  libraries: {
    ui: {},                          // "@acme/ui" → "https://assets.example.com/ui/index.mjs"
    charts: { entry: "charts.mjs" }, // "@acme/charts" → ".../charts/charts.mjs"
  },
});
```

A `sliceOrigins` entry for the same folder name replaces the folder, as it does for the `@acme/ui/` prefix. An `exactImports` key for the same specifier (for example one added by `withLocalModules`) wins over the library.

`includeRuntimeImportMap` (and `runtimeComposition`) writes resource hints right after the import map:

- `<link rel="preconnect" crossorigin>` for every origin in the import map. Always on.
- `<link rel="modulepreload" crossorigin>` for each entry flagged `preload: true`: on `externalDeps` entries, object-form `exactImports`, and `libraries`. Flag what every page loads, such as the React singleton and a shared UI library. Slices load per route, so leave them to `import()`.

```ts
externalDeps: [{ name: "react", version: "19.2.7", peerDeps: false, preload: true }],
libraries: { ui: { preload: true } },
```

Every hinted URL is read from the generated import map, so it matches what the browser fetches, `?deps=` included. Pass `resourceHints: false` to write no hints. `createResourceHints(manifest, { environment })` from `@rmc-toolkit/core` returns the same hints as data, for HTML you generate yourself. `includeHostedImportMap` writes no hints.

## Upgrading to 0.9

0.9 adds manifest `libraries` and resource hints (see [Namespace libraries and resource hints](#namespace-libraries-and-resource-hints)). Nothing you have stops working.

What you will notice: `includeRuntimeImportMap()` and `runtimeComposition()` now write `<link rel="preconnect" crossorigin>` tags for every origin in the import map, right after the import map script. Pass `resourceHints: false` to keep the previous HTML. `modulepreload` tags appear only for entries you flag with `preload: true`.

Optional: replace hand-written library `exactImports` entries such as `"@acme/ui": "https://assets.example.com/ui/index.mjs"` with `libraries: { ui: {} }`, which builds the URL from the environment's asset origin.

`@rmc-toolkit/core` adds `createResourceHints`, and the `ResourceHint` and `LibraryConfig` types.

## Upgrading to 0.8

0.8 makes a Module Boundary host and its slices share one React.

Breaking change: a host that uses `runtimeComposition()` or `externalizeRuntimeComposition()` and imports `createDynamicModuleBoundary` from `@rmc-toolkit/react` fails `vite build` and `vite dev` until it passes `ownedPackages: "share"` (see [Module Boundary hosts](#module-boundary-hosts-share-one-react-with-slices)). Such a host bundled its own React while its slices loaded the import map's copy, which breaks as soon as a slice uses a hook.

After setting `"share"`, run the build and pin whatever it asks for. Every bare import of a manifest-owned package, from your own files and from `node_modules`, must have a pinned prefixed form; for example a dependency that imports `"react-dom"` needs `{ name: "react-dom", version }` in `externalDeps` even if you only pinned `react-dom/client`. The error names the importing file and the entry to add.

Unaffected:
- Independent Mount hosts. The default, `ownedPackages: "bundle"`, keeps bundling the host's own framework.
- Hosts that render slices with `createInjectedModuleBoundary`.
- Builds that use only `createExternalMatcher()` / `createRollupExternal()`, including every slice build.

`@rmc-toolkit/core` adds `resolveOwnedImport`, `resolveOwnedImportWith` and `formatUnpinnedOwnedImport`, the resolver the plugin uses under `"share"`.

## Upgrading to 0.7

0.7 makes composition mistakes fail the build instead of the page. Upgrade, run your build, and fix what each `[rmc]` error names: every message says exactly which entry to add or which import to change.

Breaking changes:

1. **No `@esm.sh/` catch-all.** The import map no longer maps the external-deps prefix to `externalDepsOrigin`, and only pinned specifiers are external. An `@esm.sh/x` import that isn't an `externalDeps` entry or an `exactImports` key now fails the build instead of loading an unversioned CDN copy. Pin every third-party package and subpath you import.
2. **`environments.*.externalDepsOrigin` is removed.** Set `externalDepsOrigin` once, at the top level.
3. **`createExternalMatcher()` (and `createRollupExternal()`) validate the manifest** when created and throw on errors. Opt out with `{ validate: false }`. A non-empty `externalDeps` without `externalDepsOrigin` is a new error.
4. **They also throw on bundled near-miss imports** from your own files: a bare import of an owned package (`"react"`), an unpinned `@esm.sh/` import, or an unpinned JSX runtime. Opt out with `{ bundledImports: "off" }`.
5. **The Vite plugins validate the manifest** in `configResolved`. `externalizeRuntimeComposition` and `runtimeComposition()` can also report the bundled-import errors in build and dev, but only with `bundledImports: "error"`: hosts may bundle their own framework, so it's off by default there.

For JSX, pin the runtimes the compiler imports as bare keys:

```ts
exactImports: {
  "react/jsx-runtime": "https://esm.sh/react@19.2.7/jsx-runtime",
  "react/jsx-dev-runtime": "https://esm.sh/react@19.2.7/jsx-dev-runtime",
},
```

Vite 7 (Rollup) and Vite 8 (Rolldown) are both supported.

## Status

Early scaffold. The current goal is to prove the package boundaries and keep the core portable before adding framework-specific behavior.

## Security Model

The manifest is executable configuration. Every URL it references — `assetsOrigin`, `externalDepsOrigin`, per-environment `sliceOrigins`, `exactImports`, `libraries`, slice entries — becomes an import map entry or a dynamic `import()` target in the browser. Whoever controls the manifest controls what code runs on the page.

What that means in practice:

- **Treat the manifest as code, not data.** Ship it from the same trusted pipeline as your application source and review changes to it with the same rigor. Never build a manifest from user input or fetch it from an origin you don't control.
- **`validateManifest` is a linter, not a security boundary.** It checks shape and consistency (absolute HTTP(S) URLs, namespace conventions, version conflicts). It cannot distinguish a trusted origin from a hostile one that happens to be well-formed.
- **`externalDepsOrigin` is a supply-chain trust decision.** Pointing it at a public CDN (e.g. `esm.sh`) means every page trusts that CDN to serve the exact code it claims. Self-host the external dependencies if your threat model doesn't allow that.
- **Use CSP as the enforcement layer.** A `script-src` policy restricted to your `assetsOrigin` and `externalDepsOrigin` makes the browser reject module loads from anywhere else, even if a manifest entry is compromised. Import maps have no built-in integrity mechanism, so CSP is where origin restrictions are actually enforced.

## Implementation Guides

Each public method has a usage guide in [docs/implementation-guide.md](docs/implementation-guide.md).

## Example

```ts
import {
  createExternalMatcher,
  createImportMap,
  resolveRoute,
} from "@rmc-toolkit/core";

const manifest = {
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
};

const importMap = createImportMap(manifest);
const match = resolveRoute(manifest, "/search/routes");
const isExternal = createExternalMatcher(manifest);
```

## Examples

- [`examples/vite-host`](examples/vite-host): a minimal Vite host shell using `runtimeComposition()`. `npm run build` inside this directory produces `dist/index.html` with the import map already present in `<head>`, proving import maps are generated before the browser receives the page rather than injected at runtime.
- [`examples/react-slice`](examples/react-slice): a minimal slice built with Vite library mode using `createRollupExternal()`. It pins React in `externalDeps` and imports it via the `@esm.sh/react` specifier, so `npm run build` inside this directory produces a `dist/index.mjs` that never bundles React — the browser resolves it through the host's import map instead. Remove the pin and the build fails with an `[rmc]` error.

These two examples are independent, separately-verified fixtures for two distinct architectural claims — they are not wired together into a working end-to-end demo. `react-slice` exports a plain React component for `DynamicModuleBoundary`, which is a different module contract than `vite-host`'s `importModule()`/`unwrapDefault()`/`mount()` DOM contract.

## Development

```bash
npm install
npm run build
npm test
```
