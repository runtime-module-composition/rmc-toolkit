import {
  classifyBundledImportWith,
  createExternalMatcher,
  createImportMap,
  createImportMapBootstrapScript,
  createResourceHints,
  deriveClassifierData,
  formatBundledImportFinding,
  formatManifestErrors,
  formatUnpinnedOwnedImport,
  resolveImportMapSpecifier,
  resolveOwnedImportWith,
  validateManifest,
  type ExternalMatcherOptions,
  type ImportMap,
  type RuntimeCompositionManifest,
  type RuntimeEnvironment,
} from "@rmc-toolkit/core";
import type { Plugin, ResolvedConfig } from "vite";
import { jsImportMapScriptPlugin } from "vite-plugin-js-importmap-script";

export type RuntimeCompositionViteOptions = {
  manifest: RuntimeCompositionManifest;
  environment?: RuntimeEnvironment;
  includeImportMap?: boolean;
  externalize?: boolean;
  /** Write `<link rel="preconnect">` for every origin in the import map and
   *  `<link rel="modulepreload">` for every entry flagged `preload: true`,
   *  right after the import map script (see createResourceHints in
   *  @rmc-toolkit/core). Default true. */
  resourceHints?: boolean;
  /** Fail on bundled near-miss imports from the consumer's own files (see
   *  classifyBundledImport in @rmc-toolkit/core). Default "off" for these
   *  plugins: a host may legitimately bundle its own React or Vue (e.g. an
   *  Independent Mount host). Slice builds get the check by default through
   *  createRollupExternal / createExternalMatcher; set "error" here to also
   *  get it in a slice's dev server. */
  bundledImports?: "error" | "off";
  /** How bare imports of packages the manifest owns ("react",
   *  "react-dom/client", the compiler-injected "react/jsx-runtime") resolve,
   *  from the consumer's own files and node_modules alike.
   *
   *  "bundle" (default): resolved from node_modules and bundled. Right for an
   *  Independent Mount host, whose slices mount their own roots.
   *
   *  "share": rewritten to the pinned import-map specifier ("@esm.sh/react")
   *  and left external, so the host, its dependencies and every slice share
   *  one instance. Required for a Module Boundary host, which renders slices
   *  inside its own React tree. A bare import whose prefixed form isn't
   *  pinned fails the build, naming the importer and the entry to add.
   *
   *  Under "bundle", a host file that imports createDynamicModuleBoundary
   *  from @rmc-toolkit/react fails the build: that boundary needs "share". */
  ownedPackages?: "bundle" | "share";
};

/** A Rollup/Rolldown `external` function for a slice's production build:
 *  the core matcher, which validates the manifest and fails the build on
 *  bundled near-miss imports. */
export const createRollupExternal = (
  manifest: RuntimeCompositionManifest,
  options?: ExternalMatcherOptions,
): ((source: string, importer?: string, isResolved?: boolean) => boolean) =>
  createExternalMatcher(manifest, options);

/** Fails the build on manifest errors and logs its warnings through Vite's
 *  logger. Runs in every plugin's configResolved, so a manifest mistake
 *  stops `vite build` and `vite dev` before any module is processed. */
const validateManifestForVite = (
  manifest: RuntimeCompositionManifest,
  logger: Pick<ResolvedConfig["logger"], "warnOnce">,
): void => {
  const diagnostics = validateManifest(manifest);
  const errors = formatManifestErrors(diagnostics);
  if (errors) {
    throw new Error(errors);
  }
  for (const diagnostic of diagnostics) {
    // warnOnce: runtimeComposition() runs two of these plugins on one manifest.
    logger.warnOnce(`[rmc] ${diagnostic.code}: ${diagnostic.message}`);
  }
};

const isDependencyImporter = (importer: string): boolean =>
  /[\\/]node_modules[\\/]/.test(importer);

const DIRECT_BOUNDARY_FACTORY = "createDynamicModuleBoundary";

/** The React adapter as an import source: the bare specifier in `vite build`,
 *  or, in `vite dev`, the URL Vite's import analysis (which runs before a
 *  "post" transform) has already rewritten it to: ".../@rmc-toolkit/react/
 *  dist/index.js?v=…", or ".vite/deps/@rmc-toolkit_react.js" if pre-bundled. */
const isReactAdapterSource = (value: unknown): boolean =>
  typeof value === "string" &&
  /(?:^|\/)@rmc-toolkit[/_]react(?:\/|\.js|$)/.test(value.split("?")[0] ?? "");

type EstreeNode = { type: string; [key: string]: unknown };
type ModuleName = { name?: string; value?: unknown };

const nameOf = (node: unknown): unknown => {
  const named = node as ModuleName | null | undefined;
  return named?.name ?? named?.value;
};

/** Whether a parsed module takes createDynamicModuleBoundary from the React
 *  adapter: a named import or re-export of it, or a namespace import of the
 *  adapter in a file that mentions it. */
const usesDirectBoundary = (program: { body: unknown[] }, code: string): boolean =>
  program.body.some((statement) => {
    const node = statement as EstreeNode;
    if (
      (node.type !== "ImportDeclaration" && node.type !== "ExportNamedDeclaration") ||
      !isReactAdapterSource((node.source as ModuleName | null)?.value)
    ) {
      return false;
    }
    return ((node.specifiers as EstreeNode[] | undefined) ?? []).some((specifier) =>
      specifier.type === "ImportNamespaceSpecifier"
        ? code.includes(`.${DIRECT_BOUNDARY_FACTORY}`)
        : nameOf(specifier.type === "ExportSpecifier" ? specifier.local : specifier.imported) ===
          DIRECT_BOUNDARY_FACTORY,
    );
  });

const directBoundaryNeedsShare = (importer: string): string =>
  `[rmc] ${importer} uses ${DIRECT_BOUNDARY_FACTORY}, which renders slices inside this host's React tree, ` +
  `so the host and its slices must share one React. Set ownedPackages: "share" on runtimeComposition() / ` +
  `externalizeRuntimeComposition(), or render slices with createInjectedModuleBoundary instead.`;

export const externalizeRuntimeComposition = ({
  manifest,
  environment,
  bundledImports = "off",
  ownedPackages = "bundle",
}: RuntimeCompositionViteOptions): Plugin => {
  // Validation and classification happen in configResolved/resolveId below,
  // with Vite's logger and error reporting, so the matcher does neither.
  const isExternal = createExternalMatcher(manifest, {
    validate: false,
    bundledImports: "off",
  });
  const classifierData = deriveClassifierData(manifest);
  let devImportMap: ImportMap | null = null;

  return {
    name: "runtime-module-composition-externalize",
    enforce: "pre",
    config() {
      return {
        optimizeDeps: {
          noDiscovery: true,
        },
      };
    },
    configResolved(config) {
      validateManifestForVite(manifest, config.logger);

      // Vite's production build (Rollup) already handles a bare specifier
      // marked `external: true` correctly — it preserves it untouched in
      // the output bundle for the browser's import map to resolve. Vite's
      // dev server does not: its import-analysis step rewrites any bare
      // specifier merely marked external into an internal /@id/<specifier>
      // placeholder request, and nothing serves that path. Only in dev do
      // we need to resolve to the real URL ourselves instead.
      if (config.command === "serve") {
        devImportMap = createImportMap(manifest, {
          environment: environment ?? "development",
        });
      }
    },
    resolveId(source, importer) {
      if (!isExternal(source) && ownedPackages === "share") {
        // Before the node_modules exemption below: under "share" a
        // dependency's bare "react" is the second copy this option exists to
        // remove, so it is routed (or rejected) exactly like the host's own.
        const owned = resolveOwnedImportWith(classifierData, source);
        if (owned?.kind === "unpinned") {
          this.error(formatUnpinnedOwnedImport(owned, importer ?? "an entry module"));
        }
        if (owned?.kind === "shared") {
          return {
            id:
              (devImportMap && resolveImportMapSpecifier(devImportMap, owned.specifier)) ??
              owned.specifier,
            external: true,
          };
        }
      }

      if (!isExternal(source)) {
        // resolveId runs for every import in both `vite build` and the dev
        // server (which never consults Rollup's `external`), including
        // imports the JSX compiler injects, so with bundledImports: "error"
        // this is where plugin users get the same errors as
        // createRollupExternal users.
        if (bundledImports !== "off" && importer && !isDependencyImporter(importer)) {
          const finding = classifyBundledImportWith(classifierData, source);
          if (finding) {
            this.error(formatBundledImportFinding(finding, importer));
          }
        }
        return null;
      }

      // `resolved` is undefined in build mode (devImportMap is null, see
      // configResolved above). In dev it always resolves for a valid
      // manifest: isExternal() accepts only the namespace prefix and pinned
      // specifiers, and createImportMap writes an entry for each of them
      // (externalDeps entries need externalDepsOrigin, which validation
      // requires). The `?? source` fallback is a safety net only.
      const resolved =
        devImportMap && resolveImportMapSpecifier(devImportMap, source);

      return {
        id: resolved ?? source,
        external: true,
      };
    },
    transform: {
      // "post": after TypeScript/JSX are compiled away, so this.parse sees
      // plain JavaScript in both Rollup (Vite 7) and Rolldown (Vite 8). In
      // dev this also runs after import analysis, hence isReactAdapterSource.
      order: "post",
      handler(code, id) {
        if (
          ownedPackages === "share" ||
          id.startsWith("\0") ||
          isDependencyImporter(id) ||
          !code.includes(DIRECT_BOUNDARY_FACTORY) ||
          !code.includes("@rmc-toolkit")
        ) {
          return null;
        }
        if (usesDirectBoundary(this.parse(code) as { body: unknown[] }, code)) {
          this.error(directBoundaryNeedsShare(id));
        }
        return null;
      },
    },
  };
};

const HINT_ATTRIBUTE = "data-runtime-module-composition-hint";

const formatHintLinks = (
  manifest: RuntimeCompositionManifest,
  environment: RuntimeEnvironment,
): string[] =>
  createResourceHints(manifest, { environment }).map(
    (hint) =>
      `<link rel="${hint.rel}" href="${escapeAttribute(hint.href)}" crossorigin="${hint.crossorigin}" ${HINT_ATTRIBUTE}>`,
  );

const escapeAttribute = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

export const includeRuntimeImportMap = ({
  manifest,
  environment = "development",
  resourceHints = true,
}: RuntimeCompositionViteOptions): Plugin => ({
  name: "runtime-module-composition-include-import-map",
  configResolved(config) {
    validateManifestForVite(manifest, config.logger);
  },
  transformIndexHtml(html) {
    const importMap = createImportMap(manifest, { environment });
    const script = `<script type="importmap" data-runtime-module-composition>${JSON.stringify(importMap)}</script>`;
    // Hints follow the map: a modulepreload fetch ends the document's ability
    // to accept an import map, exactly like a module script.
    const block = [script, ...(resourceHints ? formatHintLinks(manifest, environment) : [])].join("\n    ");
    const existingImportMap =
      /<script[^>]*type=["']importmap["'][^>]*data-runtime-module-composition[^>]*>.*?<\/script>/s;
    const previousHints = new RegExp(`\\s*<link[^>]*${HINT_ATTRIBUTE}[^>]*>`, "g");

    if (existingImportMap.test(html)) {
      return html.replace(previousHints, "").replace(existingImportMap, () => block);
    }

    return html.includes("<head>")
      ? html.replace("<head>", `<head>\n    ${block}`)
      : `${block}\n${html}`;
  },
});

export const runtimeComposition = (
  options: RuntimeCompositionViteOptions,
): Plugin[] => {
  const plugins: Plugin[] = [];

  if (options.externalize !== false) {
    plugins.push(externalizeRuntimeComposition(options));
  }

  if (options.includeImportMap !== false) {
    plugins.push(includeRuntimeImportMap(options));
  }

  return plugins;
};

export type LocalSliceOverride = {
  name: string;
  port?: number;
  origin?: string;
};

export const buildLocalImportMapScript = (
  manifest: RuntimeCompositionManifest,
  localSlice: LocalSliceOverride,
  environment: RuntimeEnvironment = "development",
): string => {
  const origin =
    localSlice.origin ??
    (localSlice.port !== undefined ? `http://localhost:${localSlice.port}` : undefined);
  if (origin === undefined) {
    throw new Error(`localSlice "${localSlice.name}" needs port or origin`);
  }
  if (!/^https?:\/\//.test(origin)) {
    throw new Error(
      `localSlice "${localSlice.name}" origin must be an absolute http(s) URL, got "${origin}".`,
    );
  }

  const derivedManifest: RuntimeCompositionManifest = {
    ...manifest,
    environments: {
      ...manifest.environments,
      [environment]: {
        ...manifest.environments?.[environment],
        sliceOrigins: {
          ...manifest.environments?.[environment]?.sliceOrigins,
          [localSlice.name]: origin,
        },
      },
    },
  };

  return createImportMapBootstrapScript(derivedManifest, { environment });
};

export type IncludeHostedImportMapOptions = {
  manifest: RuntimeCompositionManifest;
  path?: string;
  localSlice?: LocalSliceOverride;
  environment?: RuntimeEnvironment;
};

// Consuming HTML must declare the hosted import map as an ordinary external
// script, in this exact attribute order, for the ordering-safety plugin
// below to find and reposition it:
//
//   <script data-src-type="importmap" src="/js/importmap.js"></script>
//
// Per the HTML spec, a document's "import maps allowed" flag flips to false
// (permanently, for that page load) the moment the first module script or
// modulepreload is fetched — Vite's dev server always injects its own
// `type="module"` scripts (the HMR client, and the React refresh preamble
// when using @vitejs/plugin-react). If either of those gets prepared before
// this script tag is parsed, the import map is rejected outright (not
// merely reordered), and every bare-specifier import in the app fails. Once
// rejected, a later import map can't be reinserted to recover from it either
// — the flag never flips back to true for that page load.
//
// jsImportMapScriptPlugin() closes this by removing the tag from wherever
// it naturally sits in the document and force-reinserting it immediately
// after <head> on every dev request, rather than trusting that this
// plugin's own transformIndexHtml hook happens to run after Vite's
// internal ones (an ordering relationship Vite doesn't document or
// guarantee across versions). It also appends `?dev`/`&dev` to the src so
// the served script can detect dev mode the same way
// createImportMapBootstrapScript()'s own `?dev` detection does.
//
// Restricted to `apply: "serve"`: the plugin unconditionally appends the
// dev-flag query on every transformIndexHtml call it receives, with no
// mode-awareness of its own — the calling app is responsible for only
// wiring it in for dev, exactly as it must never run during `vite build`.
export const includeHostedImportMap = ({
  manifest,
  path = "/js/importmap.js",
  localSlice,
  environment = "development",
}: IncludeHostedImportMapOptions): Plugin[] => [
  {
    name: "runtime-module-composition-hosted-import-map",
    configResolved(config) {
      validateManifestForVite(manifest, config.logger);
    },
    configureServer(server) {
      server.middlewares.use(path, (req, res, next) => {
        // Connect (which Vite's dev server middlewares are built on) mounts
        // handlers by path *prefix*: it matches any request whose pathname
        // starts with `path` and is followed by end-of-string, "/", or ".",
        // then strips the matched prefix from `req.url` before invoking the
        // handler. That means req.url here is *relative to the mount point*,
        // and a request for "/js/importmap.js.map" or
        // "/js/importmap.js/anything" also reaches this handler (as
        // req.url === "/.map" or "/anything"), not just the exact endpoint.
        // Comparing req.url against the outer `path` would never match,
        // since Connect has already removed that prefix — the only way to
        // detect "this is genuinely the exact endpoint" is to check that the
        // remaining, query-stripped req.url is empty or "/".
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD") {
          next();
          return;
        }

        const remainder = (req.url ?? "/").split("?")[0] ?? "/";
        if (remainder !== "" && remainder !== "/") {
          next();
          return;
        }

        const script = localSlice
          ? buildLocalImportMapScript(manifest, localSlice, environment)
          : createImportMapBootstrapScript(manifest, { environment });
        res.setHeader("Content-Type", "text/javascript");
        res.end(script);
      });
    },
  },
  { ...jsImportMapScriptPlugin(), apply: "serve" },
];

export { defineSliceBuild, type SliceBuildOptions } from "./slice-build.js";
