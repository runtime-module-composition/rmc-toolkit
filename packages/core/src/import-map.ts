import type {
  ExternalDepEntry,
  ImportMap,
  LibraryConfig,
  RuntimeCompositionManifest,
  RuntimeEnvironment,
  SharedDependencyConfig,
  SliceConfig,
} from "./types.js";
import { joinUrl, splitPackageSpecifier } from "./manifest.js";

const resolveSharedDependencyUrl = (
  config: SharedDependencyConfig,
  environment: RuntimeEnvironment,
): string => {
  if (typeof config === "string") {
    return config;
  }

  return config.environments?.[environment] ?? config.url;
};

const resolveSliceUrl = (
  manifest: RuntimeCompositionManifest,
  slice: SliceConfig,
  environment: RuntimeEnvironment,
): string => {
  const entry = slice.environments?.[environment] ?? slice.entry;

  if (/^https?:\/\//.test(entry)) {
    return entry;
  }

  return joinUrl(manifest.assetsOrigin, entry);
};

export type CreateImportMapOptions = {
  environment?: RuntimeEnvironment;
  devDeps?: boolean;
};

const ensurePrefix = (value: string): string =>
  value.endsWith("/") ? value : `${value}/`;

const applyDevFlag = (value: string, externalDepsOrigin: string): string => {
  if (!value.startsWith(externalDepsOrigin)) {
    return value;
  }
  return value.includes("?") ? `${value}&dev` : `${value}?dev`;
};

const resolveAssetsOrigin = (
  manifest: RuntimeCompositionManifest,
  environment: RuntimeEnvironment,
): string => manifest.environments?.[environment]?.assetsOrigin ?? manifest.assetsOrigin;

/** A sliceOrigins entry for the library's folder replaces the folder itself
 *  (as it does for the "<namespace>/<name>/" prefix), so the entry file sits
 *  directly under it. */
const resolveLibraryUrl = (
  manifest: RuntimeCompositionManifest,
  name: string,
  library: LibraryConfig,
  environment: RuntimeEnvironment,
): string => {
  const entry = library.entry ?? manifest.entryFile ?? "index.mjs";
  const folderOrigin = manifest.environments?.[environment]?.sliceOrigins?.[name];

  return folderOrigin
    ? joinUrl(folderOrigin, entry)
    : joinUrl(resolveAssetsOrigin(manifest, environment), `${name}/${entry}`);
};

type VersionIndexEntry = { version: string; entryName: string };

/**
 * One basePackage -> version lookup built from every externalDeps entry.
 * If two entries share a basePackage but declare different versions, the
 * FIRST-declared one wins here (used only for resolving other entries'
 * peerDeps references) — each entry's own URL is still built from its own
 * declared version regardless of what wins this lookup, so a genuine
 * conflict stays visible in the generated map rather than being silently
 * normalized away. See validateManifest for the diagnostic that surfaces
 * this class of mistake.
 */
const buildVersionIndex = (
  entries: ExternalDepEntry[],
): Map<string, VersionIndexEntry> => {
  const index = new Map<string, VersionIndexEntry>();

  for (const entry of entries) {
    const { basePackage } = splitPackageSpecifier(entry.name);
    if (!index.has(basePackage)) {
      index.set(basePackage, { version: entry.version, entryName: entry.name });
    }
  }

  return index;
};

/** Inserts `@version` right after the base package, preserving any subpath:
 *  "react-dom/client" + "19.2.4" -> ".../react-dom@19.2.4/client". */
const buildVersionedUrl = (origin: string, name: string, version: string): string => {
  const { basePackage, subpath } = splitPackageSpecifier(name);
  const versionedPath = subpath
    ? `${basePackage}@${version}/${subpath}`
    : `${basePackage}@${version}`;
  return joinUrl(origin, versionedPath);
};

const resolvePeerNames = (
  entry: ExternalDepEntry,
  defaultPeerDeps: string[] | undefined,
): string[] => {
  if (entry.peerDeps === false) {
    return [];
  }
  return entry.peerDeps ?? defaultPeerDeps ?? [];
};

/** A peer name with no matching externalDeps entry is silently omitted —
 *  createImportMap never throws; validateManifest is where that mistake
 *  gets surfaced, at warning level. */
const buildDepsQuery = (
  peerNames: string[],
  versionIndex: Map<string, VersionIndexEntry>,
): string =>
  peerNames
    .map((peerName) => {
      const resolved = versionIndex.get(peerName);
      return resolved ? `${peerName}@${resolved.version}` : null;
    })
    .filter((value): value is string => value !== null)
    .join(",");

export const createImportMap = (
  manifest: RuntimeCompositionManifest,
  options: CreateImportMapOptions = {},
): ImportMap => {
  const environment = options.environment ?? "production";
  const imports: Record<string, string> = {};
  const namespacePrefix = ensurePrefix(manifest.namespace);
  imports[namespacePrefix] = ensurePrefix(resolveAssetsOrigin(manifest, environment));

  const externalDepsOrigin = manifest.externalDepsOrigin;
  const externalDepsPrefix = ensurePrefix(manifest.externalDepsPrefix ?? "@esm.sh/");

  // Only pinned specifiers are mapped: there is deliberately no catch-all
  // entry for the external-deps prefix, so an unpinned "@esm.sh/x" can never
  // resolve to an unversioned CDN copy at runtime. The build matcher rejects
  // it instead (see createExternalMatcher).
  if (externalDepsOrigin) {
    const externalDeps = manifest.externalDeps ?? [];
    const versionIndex = buildVersionIndex(externalDeps);

    for (const entry of externalDeps) {
      const specifier = `${externalDepsPrefix}${entry.name}`;
      const baseUrl = buildVersionedUrl(externalDepsOrigin, entry.name, entry.version);
      const peerNames = resolvePeerNames(entry, manifest.defaultPeerDeps);
      const depsQuery = buildDepsQuery(peerNames, versionIndex);

      imports[specifier] = depsQuery ? `${baseUrl}?deps=${depsQuery}` : baseUrl;
    }
  }

  // Before exactImports, so an exact key for the same specifier (e.g. a
  // withLocalModules override) replaces the library's entry.
  for (const [name, library] of Object.entries(manifest.libraries ?? {})) {
    imports[`${namespacePrefix}${name}`] = resolveLibraryUrl(manifest, name, library, environment);
  }

  for (const [specifier, config] of Object.entries(manifest.exactImports ?? {})) {
    imports[specifier] = resolveSharedDependencyUrl(config, environment);
  }

  for (const slice of Object.values(manifest.sliceOverrides ?? {})) {
    imports[slice.specifier] = resolveSliceUrl(manifest, slice, environment);
  }

  for (const [sliceName, sliceOrigin] of Object.entries(
    manifest.environments?.[environment]?.sliceOrigins ?? {},
  )) {
    imports[`${namespacePrefix}${sliceName}/`] = ensurePrefix(sliceOrigin);
  }

  if (options.devDeps && externalDepsOrigin) {
    for (const [specifier, url] of Object.entries(imports)) {
      if (!specifier.endsWith("/") && url.startsWith(externalDepsOrigin)) {
        imports[specifier] = applyDevFlag(url, externalDepsOrigin);
      }
    }
  }

  return { imports };
};

// Note: options.devDeps has no effect here — dev-mode is always resolved at
// runtime via the generated script's own `?dev` detection, not baked in here.
export const createImportMapBootstrapScript = (
  manifest: RuntimeCompositionManifest,
  options: CreateImportMapOptions = {},
): string => {
  const environment = options.environment ?? "production";
  const { imports } = createImportMap(manifest, { environment });
  const externalDepsOrigin = manifest.externalDepsOrigin ?? "";

  return `(function () {
  var importMap = ${JSON.stringify({ imports })};
  var externalDepsOrigin = ${JSON.stringify(externalDepsOrigin)};

  var currentScript = document.currentScript;
  var isDev = false;
  if (currentScript) {
    var scriptUrl = new URL(currentScript.src, window.location.origin);
    isDev = scriptUrl.searchParams.has("dev");
  }

  var addDevFlag = function (specifier, value) {
    if (
      !isDev ||
      specifier.slice(-1) === "/" ||
      !externalDepsOrigin ||
      typeof value !== "string" ||
      value.indexOf(externalDepsOrigin) !== 0
    ) {
      return value;
    }
    return value.indexOf("?") !== -1 ? value + "&dev" : value + "?dev";
  };

  var adjustedImports = {};
  Object.keys(importMap.imports).forEach(function (specifier) {
    adjustedImports[specifier] = addDevFlag(specifier, importMap.imports[specifier]);
  });

  var script = document.createElement("script");
  script.type = "importmap";
  script.textContent = JSON.stringify({ imports: adjustedImports });
  document.head.appendChild(script);
})();
`;
};

/**
 * Resolves a specifier against an already-generated ImportMap the same way
 * a browser resolves import maps: an exact key wins; otherwise the longest
 * key ending in "/" that the specifier starts with (a prefix mapping),
 * with the remainder appended to that prefix's target. Returns undefined
 * if nothing matches.
 */
export const resolveImportMapSpecifier = (
  importMap: ImportMap,
  specifier: string,
): string | undefined => {
  if (specifier in importMap.imports) {
    return importMap.imports[specifier];
  }

  let bestPrefix: string | undefined;
  for (const key of Object.keys(importMap.imports)) {
    if (
      key.endsWith("/") &&
      specifier.startsWith(key) &&
      (bestPrefix === undefined || key.length > bestPrefix.length)
    ) {
      bestPrefix = key;
    }
  }

  if (bestPrefix === undefined) {
    return undefined;
  }

  // bestPrefix is always a real key of importMap.imports (it's derived from
  // Object.keys(importMap.imports) above), so this lookup can't actually be
  // undefined — but note this is a hand-proven invariant, not something the
  // type checker enforces here: TypeScript's `+` operator doesn't propagate
  // noUncheckedIndexedAccess's `| undefined` the way a direct type
  // annotation would. If bestPrefix's derivation ever changes, re-verify
  // this invariant still holds.
  return importMap.imports[bestPrefix] + specifier.slice(bestPrefix.length);
};

export type LocalModuleOverrides = Record<string, string>;

/**
 * Returns a copy of the manifest with each override added to exactImports,
 * pointing a specifier at a locally served module. An override replaces an
 * existing exactImports entry of the same name, and also beats a
 * sliceOverrides entry with the same specifier (that entry keeps its route
 * but its entry points at the override). The input manifest is not mutated.
 * Keys are exact specifiers: a key ending in "/" is a prefix mapping, which
 * is not supported and throws. Prefix mappings already in the manifest are
 * left as they are, so an exact override wins over the namespace prefix for
 * its own specifier only.
 */
export const withLocalModules = (
  manifest: RuntimeCompositionManifest,
  overrides: LocalModuleOverrides,
): RuntimeCompositionManifest => {
  for (const [specifier, url] of Object.entries(overrides)) {
    if (specifier.endsWith("/")) {
      throw new Error(
        `Local module override key "${specifier}" ends in "/"; keys are exact specifiers, prefix mappings are not supported.`,
      );
    }
    if (!/^https?:\/\//.test(url)) {
      throw new Error(
        `Local module override for "${specifier}" must be an absolute http(s) URL, got "${url}".`,
      );
    }
  }

  const derived: RuntimeCompositionManifest = {
    ...manifest,
    exactImports: { ...manifest.exactImports, ...overrides },
  };

  if (manifest.sliceOverrides) {
    // createImportMap writes sliceOverrides after exactImports, so a slice
    // sharing an overridden specifier must point at the override too. The
    // slice stays (routing reads it); dropping `environments` makes the
    // absolute override URL the only candidate.
    derived.sliceOverrides = Object.fromEntries(
      Object.entries(manifest.sliceOverrides).map(([name, slice]) => {
        const url = overrides[slice.specifier];
        if (url === undefined) {
          return [name, slice];
        }
        const { environments: _environments, ...rest } = slice;
        return [name, { ...rest, entry: url }];
      }),
    );
  }

  return derived;
};
