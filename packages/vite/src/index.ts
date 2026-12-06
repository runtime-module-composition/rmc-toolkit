import {
  classifyBundledImportWith,
  createExternalMatcher,
  createImportMap,
  createImportMapBootstrapScript,
  deriveClassifierData,
  formatBundledImportFinding,
  formatManifestErrors,
  resolveImportMapSpecifier,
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
  /** Fail on bundled near-miss imports from the consumer's own files (see
   *  classifyBundledImport in @rmc-toolkit/core). Default "off" for these
   *  plugins: a host may legitimately bundle its own React or Vue (e.g. an
   *  Independent Mount host), and a framework adapter it imports from
   *  node_modules is never checked anyway. Slice builds get the check by
   *  default through createRollupExternal / createExternalMatcher; set
   *  "error" here to also get it in a slice's dev server. */
  bundledImports?: "error" | "off";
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

export const externalizeRuntimeComposition = ({
  manifest,
  environment,
  bundledImports = "off",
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
  };
};

export const includeRuntimeImportMap = ({
  manifest,
  environment = "development",
}: RuntimeCompositionViteOptions): Plugin => ({
  name: "runtime-module-composition-include-import-map",
  configResolved(config) {
    validateManifestForVite(manifest, config.logger);
  },
  transformIndexHtml(html) {
    const importMap = createImportMap(manifest, { environment });
    const script = `<script type="importmap" data-runtime-module-composition>${JSON.stringify(importMap)}</script>`;
    const existingImportMap =
      /<script[^>]*type=["']importmap["'][^>]*data-runtime-module-composition[^>]*>.*?<\/script>/s;

    if (existingImportMap.test(html)) {
      return html.replace(existingImportMap, script);
    }

    return html.includes("<head>")
      ? html.replace("<head>", `<head>\n    ${script}`)
      : `${script}\n${html}`;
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
