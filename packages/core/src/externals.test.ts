import { describe, expect, test } from "vitest";
import {
  classifyBundledImport,
  createExternalMatcher,
  listExternalSpecifiers,
  listOwnedExternalPackages,
  listPinnedSpecifiers,
  formatUnpinnedOwnedImport,
  resolveOwnedImport,
} from "./externals.js";
import { defineManifest } from "./manifest.js";
import type { RuntimeCompositionManifest } from "./types.js";

const IMPORTER = "/repo/slice/src/Card.tsx";

const pinnedManifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
  externalDeps: [
    { name: "react", version: "19.2.4" },
    { name: "react-dom", version: "19.2.4" },
    { name: "@tanstack/react-query", version: "5.0.0" },
  ],
});

// The FERRY shape: no externalDepsOrigin, every third-party module pinned as
// a full URL under a prefixed exactImports key, jsx runtimes as bare keys.
const exactImportsOnlyManifest = defineManifest({
  namespace: "@ferry",
  assetsOrigin: "https://assets.example.com",
  exactImports: {
    "@esm.sh/react": "https://esm.sh/react@19.2.8",
    "@esm.sh/zustand": "https://esm.sh/zustand@5.0.1",
    "@esm.sh/zustand/middleware": "https://esm.sh/zustand@5.0.1/middleware",
    "react/jsx-runtime": "https://esm.sh/react@19.2.8/jsx-runtime",
    "react/jsx-dev-runtime": "https://esm.sh/react@19.2.8/jsx-dev-runtime",
    "@esm.sh/immer": { url: "https://esm.sh/immer@10.0.0", external: false },
  },
});

describe("listPinnedSpecifiers", () => {
  test("includes prefixed externalDeps entries, exactImports keys and sliceOverrides specifiers", () => {
    const pinned = listPinnedSpecifiers({
      ...pinnedManifest,
      exactImports: { "react/jsx-runtime": "https://esm.sh/react@19.2.4/jsx-runtime" },
      sliceOverrides: {
        legacy: { route: "/legacy/*", specifier: "@vendor/legacy", entry: "/legacy/index.mjs" },
      },
    });

    expect([...pinned].sort()).toEqual(
      [
        "@esm.sh/react",
        "@esm.sh/react-dom",
        "@esm.sh/@tanstack/react-query",
        "react/jsx-runtime",
        "@vendor/legacy",
      ].sort(),
    );
  });

  test("excludes exactImports and sliceOverrides entries opted out with external: false", () => {
    const pinned = listPinnedSpecifiers({
      ...exactImportsOnlyManifest,
      sliceOverrides: {
        legacy: {
          route: "/legacy/*",
          specifier: "@vendor/legacy",
          entry: "/legacy/index.mjs",
          external: false,
        },
      },
    });

    expect(pinned.has("@esm.sh/immer")).toBe(false);
    expect(pinned.has("@vendor/legacy")).toBe(false);
  });

  test("never contains the external-deps prefix itself", () => {
    expect(listPinnedSpecifiers(pinnedManifest).has("@esm.sh/")).toBe(false);
  });
});

describe("listExternalSpecifiers", () => {
  test("lists the namespace prefix and pinned specifiers, but not the external-deps prefix", () => {
    const specifiers = listExternalSpecifiers(pinnedManifest);

    expect(specifiers).toContain("@acme/");
    expect(specifiers).toContain("@esm.sh/react");
    expect(specifiers).not.toContain("@esm.sh/");
  });
});

describe("listOwnedExternalPackages", () => {
  test("derives base packages from prefixed pinned specifiers", () => {
    expect([...listOwnedExternalPackages(pinnedManifest)].sort()).toEqual(
      ["@tanstack/react-query", "react", "react-dom"].sort(),
    );
  });

  test("applies the prefix even when externalDepsOrigin is not set", () => {
    expect([...listOwnedExternalPackages(exactImportsOnlyManifest)].sort()).toEqual(
      ["react", "zustand"].sort(),
    );
  });

  test("honors a custom externalDepsPrefix", () => {
    const owned = listOwnedExternalPackages({
      namespace: "@acme",
      assetsOrigin: "https://assets.example.com",
      externalDepsPrefix: "@cdn/",
      exactImports: { "@cdn/react": "https://cdn.example.org/react@19.2.4" },
    });

    expect([...owned]).toEqual(["react"]);
  });
});

describe("classifyBundledImport", () => {
  test.each([
    "./local",
    "../sibling",
    "/abs/path.js",
    "\0virtual:thing",
    "node:fs",
    "data:text/javascript,export{}",
    "https://esm.sh/react",
  ])("ignores non-package source %s", (source) => {
    expect(classifyBundledImport(pinnedManifest, source)).toBeUndefined();
  });

  test("ignores pinned specifiers and the namespace prefix", () => {
    expect(classifyBundledImport(pinnedManifest, "@esm.sh/react")).toBeUndefined();
    expect(classifyBundledImport(pinnedManifest, "@acme/search/index.mjs")).toBeUndefined();
  });

  test("ignores unrelated packages that the manifest does not own", () => {
    expect(classifyBundledImport(pinnedManifest, "lodash")).toBeUndefined();
    expect(classifyBundledImport(pinnedManifest, "date-fns/format")).toBeUndefined();
  });

  test("flags a bare import of an owned package with its pinned specifier", () => {
    expect(classifyBundledImport(pinnedManifest, "react")).toEqual({
      kind: "use-owned-specifier",
      source: "react",
      preferred: "@esm.sh/react",
    });
    expect(classifyBundledImport(pinnedManifest, "@tanstack/react-query")).toEqual({
      kind: "use-owned-specifier",
      source: "@tanstack/react-query",
      preferred: "@esm.sh/@tanstack/react-query",
    });
  });

  test("requires pinning a subpath of an owned package that is not itself pinned", () => {
    expect(classifyBundledImport(pinnedManifest, "react-dom/client")).toEqual({
      kind: "pin-required",
      source: "react-dom/client",
      preferred: "@esm.sh/react-dom/client",
      entry: { name: "react-dom/client", version: "19.2.4" },
    });
  });

  test("requires pinning an unpinned prefixed specifier", () => {
    expect(classifyBundledImport(pinnedManifest, "@esm.sh/react-dom/client")).toEqual({
      kind: "pin-required",
      source: "@esm.sh/react-dom/client",
      preferred: "@esm.sh/react-dom/client",
      entry: { name: "react-dom/client", version: "19.2.4" },
    });
    expect(classifyBundledImport(pinnedManifest, "@esm.sh/lodash-es")).toEqual({
      kind: "pin-required",
      source: "@esm.sh/lodash-es",
      preferred: "@esm.sh/lodash-es",
      entry: undefined,
    });
  });

  test("reads the pinned version from an exactImports URL when there is no externalDeps entry", () => {
    expect(classifyBundledImport(exactImportsOnlyManifest, "@esm.sh/zustand/vanilla")).toEqual({
      kind: "pin-required",
      source: "@esm.sh/zustand/vanilla",
      preferred: "@esm.sh/zustand/vanilla",
      entry: { name: "zustand/vanilla", version: "5.0.1" },
    });
  });

  test("flags a bare import of an owned package when the manifest has no externalDepsOrigin", () => {
    expect(classifyBundledImport(exactImportsOnlyManifest, "react")).toEqual({
      kind: "use-owned-specifier",
      source: "react",
      preferred: "@esm.sh/react",
    });
    expect(classifyBundledImport(exactImportsOnlyManifest, "zustand/middleware")).toEqual({
      kind: "use-owned-specifier",
      source: "zustand/middleware",
      preferred: "@esm.sh/zustand/middleware",
    });
  });

  test("flags a compiler-injected jsx runtime of an owned package that is not pinned", () => {
    for (const source of ["react/jsx-runtime", "react/jsx-dev-runtime"]) {
      expect(classifyBundledImport(pinnedManifest, source)).toEqual({
        kind: "jsx-runtime",
        source,
        runtimeKeys: ["react/jsx-runtime", "react/jsx-dev-runtime"],
      });
    }
  });

  test("accepts jsx runtimes pinned as bare exact keys", () => {
    expect(classifyBundledImport(exactImportsOnlyManifest, "react/jsx-runtime")).toBeUndefined();
    expect(classifyBundledImport(exactImportsOnlyManifest, "react/jsx-dev-runtime")).toBeUndefined();
  });

  test("does not treat an external: false entry as owned", () => {
    expect(classifyBundledImport(exactImportsOnlyManifest, "immer")).toBeUndefined();
  });
});

describe("resolveOwnedImport", () => {
  test.each(["./local", "/abs/path.js", "\0virtual:thing", "node:fs", "https://esm.sh/react"])(
    "ignores non-package source %s",
    (source) => {
      expect(resolveOwnedImport(pinnedManifest, source)).toBeUndefined();
    },
  );

  test("ignores pinned, prefixed, namespace and unowned sources", () => {
    expect(resolveOwnedImport(pinnedManifest, "@esm.sh/react")).toBeUndefined();
    expect(resolveOwnedImport(pinnedManifest, "@esm.sh/lodash-es")).toBeUndefined();
    expect(resolveOwnedImport(pinnedManifest, "@acme/search/index.mjs")).toBeUndefined();
    expect(resolveOwnedImport(pinnedManifest, "lodash")).toBeUndefined();
    expect(resolveOwnedImport(exactImportsOnlyManifest, "react/jsx-runtime")).toBeUndefined();
  });

  test("routes a bare import of an owned package to its pinned specifier", () => {
    expect(resolveOwnedImport(pinnedManifest, "react")).toEqual({
      kind: "shared",
      source: "react",
      specifier: "@esm.sh/react",
    });
    expect(resolveOwnedImport(pinnedManifest, "@tanstack/react-query")).toEqual({
      kind: "shared",
      source: "@tanstack/react-query",
      specifier: "@esm.sh/@tanstack/react-query",
    });
    expect(resolveOwnedImport(exactImportsOnlyManifest, "zustand/middleware")).toEqual({
      kind: "shared",
      source: "zustand/middleware",
      specifier: "@esm.sh/zustand/middleware",
    });
  });

  test("reports an owned subpath whose prefixed form is not pinned, with the entry to add", () => {
    expect(resolveOwnedImport(pinnedManifest, "react-dom/client")).toEqual({
      kind: "unpinned",
      source: "react-dom/client",
      specifier: "@esm.sh/react-dom/client",
      entry: { name: "react-dom/client", version: "19.2.4" },
    });
    expect(resolveOwnedImport(pinnedManifest, "react/jsx-runtime")).toEqual({
      kind: "unpinned",
      source: "react/jsx-runtime",
      specifier: "@esm.sh/react/jsx-runtime",
      entry: { name: "react/jsx-runtime", version: "19.2.4" },
    });
  });

  test("does not treat an external: false entry as owned", () => {
    expect(resolveOwnedImport(exactImportsOnlyManifest, "immer")).toBeUndefined();
  });

  test("formats the unpinned error with the importer and the entry to add", () => {
    const resolution = resolveOwnedImport(pinnedManifest, "react-dom/client");
    if (resolution?.kind !== "unpinned") throw new Error("expected unpinned");
    expect(formatUnpinnedOwnedImport(resolution, "/repo/node_modules/ui-kit/index.js")).toBe(
      '[rmc] /repo/node_modules/ui-kit/index.js imports "react-dom/client", which belongs to a package the manifest shares, ' +
        'but "@esm.sh/react-dom/client" isn\'t pinned, so it can\'t resolve through the import map. ' +
        'Add { name: "react-dom/client", version: "19.2.4" } to externalDeps (or an exactImports key "@esm.sh/react-dom/client").',
    );
  });

  test("formats the unpinned error without an entry when no version is known", () => {
    const manifest = defineManifest({
      namespace: "@acme",
      assetsOrigin: "https://assets.example.com",
      exactImports: { "@esm.sh/ui-kit": "https://cdn.example.com/ui-kit.js" },
    });
    const resolution = resolveOwnedImport(manifest, "ui-kit/button");
    expect(resolution).toEqual({
      kind: "unpinned",
      source: "ui-kit/button",
      specifier: "@esm.sh/ui-kit/button",
      entry: undefined,
    });
    if (resolution?.kind !== "unpinned") throw new Error("expected unpinned");
    expect(formatUnpinnedOwnedImport(resolution, "/repo/src/App.tsx")).toMatch(
      /Pin it: add an externalDeps entry or an exactImports key "@esm\.sh\/ui-kit\/button"\.$/,
    );
  });
});

describe("createExternalMatcher", () => {
  test("externalizes pinned specifiers and the namespace prefix", () => {
    const isExternal = createExternalMatcher(pinnedManifest);

    expect(isExternal("@esm.sh/react", IMPORTER, false)).toBe(true);
    expect(isExternal("@acme/search/index.mjs", IMPORTER, false)).toBe(true);
    expect(isExternal("lodash", IMPORTER, false)).toBe(false);
  });

  test("no longer externalizes everything under the external-deps prefix", () => {
    const isExternal = createExternalMatcher(pinnedManifest);

    expect(isExternal("@esm.sh/lodash-es")).toBe(false);
  });

  test("throws an actionable error for a bare import of an owned package", () => {
    const isExternal = createExternalMatcher(pinnedManifest);

    expect(() => isExternal("react", IMPORTER, false)).toThrowError(
      /Card\.tsx imports "react", which the manifest owns as "@esm\.sh\/react"\. Import "@esm\.sh\/react" instead\. Don't install "react" from npm/,
    );
  });

  test("throws an actionable error for an unpinned prefixed import", () => {
    const isExternal = createExternalMatcher(pinnedManifest);

    expect(() => isExternal("@esm.sh/react-dom/client", IMPORTER, false)).toThrowError(
      /imports "@esm\.sh\/react-dom\/client", which isn't pinned\. Add \{ name: "react-dom\/client", version: "19\.2\.4" \} to externalDeps/,
    );
  });

  test("throws an actionable error for an unpinned jsx runtime", () => {
    const isExternal = createExternalMatcher(pinnedManifest);

    expect(() => isExternal("react/jsx-runtime", IMPORTER, false)).toThrowError(
      /needs "react\/jsx-runtime" \(added by the JSX compiler\).*Add "react\/jsx-runtime" and "react\/jsx-dev-runtime" as exactImports keys/s,
    );
  });

  test("does not classify resolved ids, node_modules importers, or calls without an importer", () => {
    const isExternal = createExternalMatcher(pinnedManifest);

    expect(isExternal("react", IMPORTER, true)).toBe(false);
    expect(isExternal("react", "/repo/node_modules/some-lib/index.js", false)).toBe(false);
    expect(isExternal("react", "C:\\repo\\node_modules\\some-lib\\index.js", false)).toBe(false);
    expect(isExternal("react")).toBe(false);
  });

  test("bundledImports: off disables classification", () => {
    const isExternal = createExternalMatcher(pinnedManifest, { bundledImports: "off" });

    expect(isExternal("react", IMPORTER, false)).toBe(false);
  });

  test("validates the manifest on creation and throws on errors", () => {
    const invalid: RuntimeCompositionManifest = {
      namespace: "@acme",
      assetsOrigin: "assets.example.com",
      externalDeps: [{ name: "react", version: "19.2.4" }],
    };

    expect(() => createExternalMatcher(invalid)).toThrowError(/assets-origin-url/);
    expect(() => createExternalMatcher(invalid)).toThrowError(/external-deps-origin-missing/);
  });

  test("validate: false skips validation", () => {
    expect(() =>
      createExternalMatcher(
        { namespace: "@acme", assetsOrigin: "assets.example.com" },
        { validate: false },
      ),
    ).not.toThrow();
  });

  test("does not throw on warnings", () => {
    expect(() =>
      createExternalMatcher({ namespace: "acme", assetsOrigin: "https://assets.example.com" }),
    ).not.toThrow();
  });
});
