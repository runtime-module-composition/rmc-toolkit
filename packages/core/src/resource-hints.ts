import { createImportMap } from "./import-map.js";
import type { RuntimeCompositionManifest, RuntimeEnvironment } from "./types.js";

export type ResourceHint = {
  rel: "preconnect" | "modulepreload";
  href: string;
  /** Always "anonymous": module scripts are fetched in CORS mode, and a hint
   *  in another mode opens a connection or fills a cache entry the module
   *  fetch can't use. */
  crossorigin: "anonymous";
};

export type CreateResourceHintsOptions = {
  environment?: RuntimeEnvironment;
};

const ensurePrefix = (value: string): string =>
  value.endsWith("/") ? value : `${value}/`;

/** Specifiers of every entry flagged `preload: true`, in manifest order:
 *  externalDeps, then object-form exactImports, then libraries. */
const flaggedSpecifiers = (manifest: RuntimeCompositionManifest): string[] => {
  const externalDepsPrefix = ensurePrefix(manifest.externalDepsPrefix ?? "@esm.sh/");
  const namespacePrefix = ensurePrefix(manifest.namespace);

  return [
    ...(manifest.externalDeps ?? [])
      .filter((entry) => entry.preload)
      .map((entry) => `${externalDepsPrefix}${entry.name}`),
    ...Object.entries(manifest.exactImports ?? {})
      .filter(([, config]) => typeof config !== "string" && config.preload)
      .map(([specifier]) => specifier),
    ...Object.entries(manifest.libraries ?? {})
      .filter(([, library]) => library.preload)
      .map(([name]) => `${namespacePrefix}${name}`),
  ];
};

/**
 * Resource hints for a host's HTML, derived from the same import map the
 * page is served with, so every URL matches what the module loader fetches:
 *
 * - `preconnect` to each unique origin in the import map, in map order.
 * - `modulepreload` for each entry flagged `preload: true`, using the URL its
 *   specifier has in the map. A flagged specifier that a later exactImports
 *   key overrides preloads the override's URL.
 *
 * Preconnects come first. Emit the hints after the import map script: a
 * modulepreload fetch ends the document's ability to accept an import map.
 */
export const createResourceHints = (
  manifest: RuntimeCompositionManifest,
  options: CreateResourceHintsOptions = {},
): ResourceHint[] => {
  const { imports } = createImportMap(manifest, { environment: options.environment ?? "production" });

  const origins = new Set(Object.values(imports).map((url) => new URL(url).origin));
  const preloads = new Set(
    flaggedSpecifiers(manifest)
      .map((specifier) => imports[specifier])
      .filter((url): url is string => url !== undefined),
  );

  return [
    ...[...origins].map((href) => ({ rel: "preconnect" as const, href, crossorigin: "anonymous" as const })),
    ...[...preloads].map((href) => ({ rel: "modulepreload" as const, href, crossorigin: "anonymous" as const })),
  ];
};
