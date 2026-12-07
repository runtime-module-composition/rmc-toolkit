import type {
  ExternalDepEntry,
  RuntimeCompositionDiagnostic,
  RuntimeCompositionManifest,
  SharedDependencyConfig,
} from "./types.js";
import { splitPackageSpecifier } from "./manifest.js";

/** Every URL a SharedDependencyConfig can resolve to across environments —
 *  the plain string itself, or the object form's base `url` plus every
 *  per-environment override. */
const urlsFor = (config: SharedDependencyConfig): string[] => {
  if (typeof config === "string") {
    return [config];
  }
  return [config.url, ...Object.values(config.environments ?? {})];
};

export const validateManifest = (
  manifest: RuntimeCompositionManifest,
): RuntimeCompositionDiagnostic[] => {
  const diagnostics: RuntimeCompositionDiagnostic[] = [];

  if (!manifest.namespace.startsWith("@")) {
    diagnostics.push({
      level: "warning",
      code: "namespace-format",
      message: "Manifest namespace should be a bare package scope, e.g. @acme.",
    });
  }

  if (!/^https?:\/\//.test(manifest.assetsOrigin)) {
    diagnostics.push({
      level: "error",
      code: "assets-origin-url",
      message: "assetsOrigin must be an absolute HTTP(S) URL.",
    });
  }

  if (
    manifest.externalDepsOrigin &&
    !/^https?:\/\//.test(manifest.externalDepsOrigin)
  ) {
    diagnostics.push({
      level: "error",
      code: "external-deps-origin-url",
      message: "externalDepsOrigin must be an absolute HTTP(S) URL.",
    });
  }

  if ((manifest.externalDeps?.length ?? 0) > 0 && !manifest.externalDepsOrigin) {
    diagnostics.push({
      level: "error",
      code: "external-deps-origin-missing",
      message:
        "externalDeps is set but externalDepsOrigin is not, so its entries have no URL in the import map.",
    });
  }

  if (
    manifest.externalDepsPrefix &&
    !manifest.externalDepsPrefix.endsWith("/")
  ) {
    diagnostics.push({
      level: "warning",
      code: "external-deps-prefix-format",
      message: "externalDepsPrefix should end with / for import-map prefix matching.",
    });
  }

  for (const [specifier, config] of Object.entries(manifest.exactImports ?? {})) {
    for (const url of urlsFor(config)) {
      if (!/^https?:\/\//.test(url)) {
        diagnostics.push({
          level: "error",
          code: "exact-import-url",
          message: `exactImports["${specifier}"] must resolve to an absolute HTTP(S) URL, got "${url}".`,
        });
      }
    }
  }

  for (const [sliceName, slice] of Object.entries(manifest.sliceOverrides ?? {})) {
    if (!slice.specifier.startsWith(`${manifest.namespace}/`)) {
      diagnostics.push({
        level: "warning",
        code: "slice-specifier-namespace",
        message: `Slice "${sliceName}" specifier should start with ${manifest.namespace}/.`,
      });
    }

    if (!slice.entry.endsWith(".mjs") && !/^https?:\/\//.test(slice.entry)) {
      diagnostics.push({
        level: "warning",
        code: "slice-entry-extension",
        message: `Slice "${sliceName}" entry should usually point to an ESM .mjs asset.`,
      });
    }
  }

  for (const [name, library] of Object.entries(manifest.libraries ?? {})) {
    if (name === "" || name.includes("/")) {
      diagnostics.push({
        level: "error",
        code: "library-name-format",
        message: `Library name "${name}" must be a single path segment: the folder under ${manifest.namespace}/.`,
      });
    }

    if (library.entry && !/\.m?js$/.test(library.entry)) {
      diagnostics.push({
        level: "warning",
        code: "library-entry-extension",
        message: `Library "${name}" entry should point to an ESM .mjs or .js asset, got "${library.entry}".`,
      });
    }
  }

  for (const [route, override] of Object.entries(manifest.routeOverrides ?? {})) {
    const specifier = typeof override === "string" ? override : override.specifier;

    if (!route.startsWith("/")) {
      diagnostics.push({
        level: "warning",
        code: "route-override-format",
        message: `Route override "${route}" should start with /.`,
      });
    }

    if (!specifier.startsWith(`${manifest.namespace}/`)) {
      diagnostics.push({
        level: "warning",
        code: "route-override-specifier-namespace",
        message: `Route override "${route}" specifier should start with ${manifest.namespace}/.`,
      });
    }
  }

  const externalDeps = manifest.externalDeps ?? [];
  const entriesByBasePackage = new Map<string, ExternalDepEntry[]>();

  for (const entry of externalDeps) {
    const { basePackage } = splitPackageSpecifier(entry.name);
    const group = entriesByBasePackage.get(basePackage) ?? [];
    group.push(entry);
    entriesByBasePackage.set(basePackage, group);
  }

  for (const [basePackage, group] of entriesByBasePackage) {
    const distinctVersions = new Set(group.map((entry) => entry.version));

    if (distinctVersions.size > 1) {
      diagnostics.push({
        level: "warning",
        code: "external-deps-version-conflict",
        message: `externalDeps entries ${group
          .map((entry) => `"${entry.name}"@${entry.version}`)
          .join(", ")} all resolve to package "${basePackage}" but declare different versions.`,
      });
    }
  }

  for (const entry of externalDeps) {
    const peerNames =
      entry.peerDeps === false
        ? []
        : (entry.peerDeps ?? manifest.defaultPeerDeps ?? []);

    for (const peerName of peerNames) {
      if (!entriesByBasePackage.has(peerName)) {
        diagnostics.push({
          level: "warning",
          code: "external-deps-unresolvable-peer",
          message: `externalDeps entry "${entry.name}" lists peer dependency "${peerName}", but no externalDeps entry declares a version for "${peerName}".`,
        });
      }
    }
  }

  return diagnostics;
};
