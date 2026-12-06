import type {
  RuntimeCompositionDiagnostic,
  RuntimeCompositionManifest,
  SharedDependencyConfig,
} from "./types.js";
import { splitPackageSpecifier, trimTrailingSlash } from "./manifest.js";
import { validateManifest } from "./validation.js";

export const isSharedExternal = (config: SharedDependencyConfig): boolean =>
  typeof config === "string" ? true : config.external !== false;

/** The naming convention for third-party keys ("@esm.sh/react" is the shared
 *  form of "react"). It applies whether or not externalDepsOrigin is set:
 *  the origin only builds URLs for externalDeps entries. */
export const resolveExternalDepsPrefix = (
  manifest: RuntimeCompositionManifest,
): string => manifest.externalDepsPrefix ?? "@esm.sh/";

/** Exact specifiers the manifest pins: prefixed externalDeps entries,
 *  exactImports keys and sliceOverrides specifiers, minus any opted out with
 *  `external: false`. These are what a build leaves external; nothing under
 *  the external-deps prefix is external unless it is pinned here. */
export const listPinnedSpecifiers = (
  manifest: RuntimeCompositionManifest,
): Set<string> => {
  const prefix = resolveExternalDepsPrefix(manifest);
  const pinned = new Set<string>();

  for (const entry of manifest.externalDeps ?? []) {
    pinned.add(`${prefix}${entry.name}`);
  }
  for (const [specifier, config] of Object.entries(manifest.exactImports ?? {})) {
    if (isSharedExternal(config)) {
      pinned.add(specifier);
    }
  }
  for (const slice of Object.values(manifest.sliceOverrides ?? {})) {
    if (slice.external !== false) {
      pinned.add(slice.specifier);
    }
  }

  return pinned;
};

/** Base package names the manifest owns: the base package of every pinned
 *  specifier under the external-deps prefix ("@esm.sh/react-dom/client"
 *  owns "react-dom"). */
export const listOwnedExternalPackages = (
  manifest: RuntimeCompositionManifest,
): Set<string> => {
  const prefix = resolveExternalDepsPrefix(manifest);
  const owned = new Set<string>();

  for (const specifier of listPinnedSpecifiers(manifest)) {
    if (specifier.startsWith(prefix)) {
      owned.add(splitPackageSpecifier(specifier.slice(prefix.length)).basePackage);
    }
  }

  return owned;
};

/** The namespace prefix plus every pinned specifier. */
export const listExternalSpecifiers = (
  manifest: RuntimeCompositionManifest,
): string[] => [
  `${trimTrailingSlash(manifest.namespace)}/`,
  ...listPinnedSpecifiers(manifest),
];

export type BundledImportFinding =
  | { kind: "use-owned-specifier"; source: string; preferred: string }
  | {
      kind: "pin-required";
      source: string;
      preferred: string;
      entry: { name: string; version: string } | undefined;
    }
  | { kind: "jsx-runtime"; source: string; runtimeKeys: string[] };

export type BundledImportClassifierData = {
  pinned: ReadonlySet<string>;
  owned: ReadonlySet<string>;
  prefix: string;
  namespace: string;
  /** Pinned version per base package, where one is known. */
  versions: ReadonlyMap<string, string>;
};

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Reads "<basePackage>@<version>" out of a pinned URL, e.g.
 *  "https://esm.sh/react@19.2.8/jsx-runtime" -> "19.2.8". */
const versionFromUrl = (url: string, basePackage: string): string | undefined =>
  new RegExp(`/${escapeRegExp(basePackage)}@([^/?&#]+)`).exec(url)?.[1];

const collectVersions = (
  manifest: RuntimeCompositionManifest,
  prefix: string,
): Map<string, string> => {
  const versions = new Map<string, string>();

  for (const entry of manifest.externalDeps ?? []) {
    const { basePackage } = splitPackageSpecifier(entry.name);
    if (!versions.has(basePackage)) {
      versions.set(basePackage, entry.version);
    }
  }

  for (const [specifier, config] of Object.entries(manifest.exactImports ?? {})) {
    if (!specifier.startsWith(prefix) || !isSharedExternal(config)) {
      continue;
    }
    const { basePackage } = splitPackageSpecifier(specifier.slice(prefix.length));
    const url = typeof config === "string" ? config : config.url;
    const version = versionFromUrl(url, basePackage);
    if (version && !versions.has(basePackage)) {
      versions.set(basePackage, version);
    }
  }

  return versions;
};

export const deriveClassifierData = (
  manifest: RuntimeCompositionManifest,
): BundledImportClassifierData => {
  const prefix = resolveExternalDepsPrefix(manifest);
  return {
    pinned: listPinnedSpecifiers(manifest),
    owned: listOwnedExternalPackages(manifest),
    prefix,
    namespace: trimTrailingSlash(manifest.namespace),
    versions: collectVersions(manifest, prefix),
  };
};

const isPackageLikeSource = (source: string): boolean =>
  source.length > 0 &&
  !source.startsWith(".") &&
  !source.startsWith("/") &&
  !source.startsWith("\0") &&
  !/^[a-z][a-z0-9+.-]*:/i.test(source);

const JSX_RUNTIME_SUBPATHS = new Set(["jsx-runtime", "jsx-dev-runtime"]);

const pinEntryFor = (
  data: BundledImportClassifierData,
  name: string,
): { name: string; version: string } | undefined => {
  const version = data.versions.get(splitPackageSpecifier(name).basePackage);
  return version ? { name, version } : undefined;
};

/** Pure classifier over plain data, so editor tooling can wrap it without
 *  holding a manifest. Returns undefined unless `source` is a mistake the
 *  build should stop on: a bare import of an owned package, an unpinned
 *  prefixed import, or an unpinned jsx runtime of an owned package. */
export const classifyBundledImportWith = (
  data: BundledImportClassifierData,
  source: string,
): BundledImportFinding | undefined => {
  if (!isPackageLikeSource(source) || data.pinned.has(source)) {
    return undefined;
  }
  if (source.startsWith(`${data.namespace}/`)) {
    return undefined;
  }
  if (source.startsWith(data.prefix)) {
    return {
      kind: "pin-required",
      source,
      preferred: source,
      entry: pinEntryFor(data, source.slice(data.prefix.length)),
    };
  }

  const { basePackage, subpath } = splitPackageSpecifier(source);
  if (!data.owned.has(basePackage)) {
    return undefined;
  }
  if (subpath !== null && JSX_RUNTIME_SUBPATHS.has(subpath)) {
    return {
      kind: "jsx-runtime",
      source,
      runtimeKeys: [`${basePackage}/jsx-runtime`, `${basePackage}/jsx-dev-runtime`],
    };
  }

  const preferred = `${data.prefix}${source}`;
  if (data.pinned.has(preferred)) {
    return { kind: "use-owned-specifier", source, preferred };
  }
  return { kind: "pin-required", source, preferred, entry: pinEntryFor(data, source) };
};

export const classifyBundledImport = (
  manifest: RuntimeCompositionManifest,
  source: string,
): BundledImportFinding | undefined =>
  classifyBundledImportWith(deriveClassifierData(manifest), source);

export type OwnedImportResolution =
  /** Route `source` to this pinned specifier and leave it external. */
  | { kind: "shared"; source: string; specifier: string }
  /** `source` belongs to an owned package, but `specifier` isn't pinned. */
  | {
      kind: "unpinned";
      source: string;
      specifier: string;
      entry: { name: string; version: string } | undefined;
    };

/** For a bare import of a package the manifest owns ("react",
 *  "react-dom/client", the compiler-injected "react/jsx-runtime"), the pinned
 *  import-map specifier it must resolve to so the page holds one instance of
 *  that package. Returns undefined for anything already pinned, the
 *  namespace, prefixed or non-package sources, and packages the manifest
 *  doesn't own. Pure over plain data, like classifyBundledImportWith. */
export const resolveOwnedImportWith = (
  data: BundledImportClassifierData,
  source: string,
): OwnedImportResolution | undefined => {
  if (!isPackageLikeSource(source) || data.pinned.has(source)) {
    return undefined;
  }
  if (source.startsWith(`${data.namespace}/`) || source.startsWith(data.prefix)) {
    return undefined;
  }
  if (!data.owned.has(splitPackageSpecifier(source).basePackage)) {
    return undefined;
  }

  const specifier = `${data.prefix}${source}`;
  return data.pinned.has(specifier)
    ? { kind: "shared", source, specifier }
    : { kind: "unpinned", source, specifier, entry: pinEntryFor(data, source) };
};

export const resolveOwnedImport = (
  manifest: RuntimeCompositionManifest,
  source: string,
): OwnedImportResolution | undefined =>
  resolveOwnedImportWith(deriveClassifierData(manifest), source);

export const formatUnpinnedOwnedImport = (
  resolution: Extract<OwnedImportResolution, { kind: "unpinned" }>,
  importer: string,
): string => {
  const what = resolution.entry
    ? `Add { name: "${resolution.entry.name}", version: "${resolution.entry.version}" } to externalDeps (or an exactImports key "${resolution.specifier}")`
    : `Pin it: add an externalDeps entry or an exactImports key "${resolution.specifier}"`;
  return (
    `[rmc] ${importer} imports "${resolution.source}", which belongs to a package the manifest shares, ` +
    `but "${resolution.specifier}" isn't pinned, so it can't resolve through the import map. ${what}.`
  );
};

const NO_NPM = "Don't install it from npm: that bundles a second copy.";

export const formatBundledImportFinding = (
  finding: BundledImportFinding,
  importer: string,
): string => {
  switch (finding.kind) {
    case "use-owned-specifier":
      return (
        `[rmc] ${importer} imports "${finding.source}", which the manifest owns as "${finding.preferred}". ` +
        `Import "${finding.preferred}" instead. Don't install "${finding.source}" from npm: that bundles a second copy.`
      );
    case "pin-required": {
      const what = finding.entry
        ? `Add { name: "${finding.entry.name}", version: "${finding.entry.version}" } to externalDeps (or an exactImports key "${finding.preferred}")`
        : `Pin it: add an externalDeps entry or an exactImports key "${finding.preferred}"`;
      const rewrite =
        finding.preferred === finding.source ? "" : `, then import "${finding.preferred}"`;
      return (
        `[rmc] ${importer} imports "${finding.source}", which isn't pinned. ` +
        `${what}${rewrite}. ${NO_NPM}`
      );
    }
    case "jsx-runtime":
      return (
        `[rmc] ${importer} needs "${finding.source}" (added by the JSX compiler), which isn't pinned. ` +
        `Add ${finding.runtimeKeys.map((key) => `"${key}"`).join(" and ")} as exactImports keys ` +
        `pinned to the same version as the owned package.`
      );
  }
};

export const formatManifestErrors = (
  diagnostics: RuntimeCompositionDiagnostic[],
): string | undefined => {
  const errors = diagnostics.filter((d) => d.level === "error");
  return errors.length > 0
    ? errors.map((d) => `[rmc] ${d.code}: ${d.message}`).join("\n")
    : undefined;
};

export type ExternalMatcherOptions = {
  /** Run validateManifest on creation and throw on error-level diagnostics.
   *  Default true. */
  validate?: boolean;
  /** Throw on bundled near-miss imports (see classifyBundledImport).
   *  Default "error". */
  bundledImports?: "error" | "off";
};

const isDependencyImporter = (importer: string): boolean =>
  /[\\/]node_modules[\\/]/.test(importer);

/** A Rollup/Vite `external` function. Externalizes only pinned specifiers
 *  and the namespace prefix. Given Rollup's importer/isResolved arguments, it
 *  also fails the build on bundled near-miss imports from the consumer's own
 *  files; called with a source alone, it only answers true/false. */
export const createExternalMatcher = (
  manifest: RuntimeCompositionManifest,
  options: ExternalMatcherOptions = {},
): ((source: string, importer?: string, isResolved?: boolean) => boolean) => {
  if (options.validate !== false) {
    const message = formatManifestErrors(validateManifest(manifest));
    if (message) {
      throw new Error(message);
    }
  }

  const data = deriveClassifierData(manifest);
  const namespacePrefix = `${data.namespace}/`;
  const classify = options.bundledImports !== "off";

  return (source, importer, isResolved) => {
    if (data.pinned.has(source) || source.startsWith(namespacePrefix)) {
      return true;
    }
    if (classify && isResolved !== true && importer && !isDependencyImporter(importer)) {
      const finding = classifyBundledImportWith(data, source);
      if (finding) {
        throw new Error(formatBundledImportFinding(finding, importer));
      }
    }
    return false;
  };
};
