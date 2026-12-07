import { describe, expect, test } from "vitest";
import { createImportMap, resolveImportMapSpecifier, withLocalModules } from "./import-map.js";
import { defineManifest } from "./manifest.js";
import { validateManifest } from "./validation.js";

const manifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  exactImports: { "@acme/ui": "https://assets.example.com/ui/index.mjs" },
});
const origin = "https://local.example.test:3000";

describe("withLocalModules", () => {
  test("appends overrides as string exactImports and keeps the originals", () => {
    const derived = withLocalModules(manifest, {
      "@acme/search/index.mjs": `${origin}/repos/search/src/index.tsx`,
    });
    expect(derived.exactImports).toEqual({
      "@acme/ui": "https://assets.example.com/ui/index.mjs",
      "@acme/search/index.mjs": `${origin}/repos/search/src/index.tsx`,
    });
    expect(manifest.exactImports).toEqual({ "@acme/ui": "https://assets.example.com/ui/index.mjs" });
  });

  test("replaces an existing exact import", () => {
    const derived = withLocalModules(manifest, { "@acme/ui": `${origin}/repos/ui/src/index.ts` });
    expect(derived.exactImports?.["@acme/ui"]).toBe(`${origin}/repos/ui/src/index.ts`);
  });

  test("leaves prefix mappings untouched; an exact key wins over the namespace prefix", () => {
    const derived = withLocalModules(manifest, {
      "@acme/search/index.mjs": `${origin}/repos/search/src/index.tsx`,
    });
    const map = createImportMap(derived, { environment: "development" });
    expect(map.imports["@acme/"]).toBe("https://assets.example.com/");
    expect(resolveImportMapSpecifier(map, "@acme/search/index.mjs")).toBe(`${origin}/repos/search/src/index.tsx`);
    expect(resolveImportMapSpecifier(map, "@acme/search/other.mjs")).toBe("https://assets.example.com/search/other.mjs");
  });

  test("beats a sliceOverrides entry with the same specifier and keeps its route", () => {
    const withSlice = defineManifest({
      namespace: "@acme",
      assetsOrigin: "https://assets.example.com",
      sliceOverrides: {
        search: {
          route: "/search",
          specifier: "@acme/search/index.mjs",
          entry: "search/custom.mjs",
          environments: { development: "https://dev.example.com/search.mjs" },
        },
      },
    });
    const derived = withLocalModules(withSlice, {
      "@acme/search/index.mjs": `${origin}/repos/search/src/index.tsx`,
    });
    const map = createImportMap(derived, { environment: "development" });
    expect(map.imports["@acme/search/index.mjs"]).toBe(`${origin}/repos/search/src/index.tsx`);
    expect(derived.sliceOverrides?.search?.route).toBe("/search");
    expect(withSlice.sliceOverrides?.search?.entry).toBe("search/custom.mjs");
  });

  test("throws on a prefix-style key ending in a slash, naming the key", () => {
    expect(() => withLocalModules(manifest, { "@acme/search/": `${origin}/repos/search/src/` }))
      .toThrow(/@acme\/search\//);
  });

  test("throws on a non-absolute URL, naming the specifier", () => {
    expect(() => withLocalModules(manifest, { "@acme/search/index.mjs": "/repos/search/src/index.tsx" }))
      .toThrow(/@acme\/search\/index\.mjs/);
  });
});

describe("createImportMap libraries", () => {
  const withLibraries = defineManifest({
    namespace: "@acme",
    assetsOrigin: "https://assets.example.com",
    entryFile: "main.mjs",
    environments: {
      preview: { assetsOrigin: "https://preview.example.com" },
      development: { sliceOrigins: { ui: "http://localhost:5175" } },
    },
    libraries: {
      ui: {},
      charts: { entry: "charts.js" },
    },
  });

  test("maps the bare library specifier to <assetsOrigin>/<name>/<entryFile>", () => {
    const map = createImportMap(withLibraries);
    expect(map.imports["@acme/ui"]).toBe("https://assets.example.com/ui/main.mjs");
  });

  test("uses a library's own entry over entryFile", () => {
    const map = createImportMap(withLibraries);
    expect(map.imports["@acme/charts"]).toBe("https://assets.example.com/charts/charts.js");
  });

  test("defaults to index.mjs when no entryFile is set", () => {
    const map = createImportMap(
      defineManifest({ namespace: "@acme", assetsOrigin: "https://a.example.com", libraries: { ui: {} } }),
    );
    expect(map.imports["@acme/ui"]).toBe("https://a.example.com/ui/index.mjs");
  });

  test("follows the environment's assetsOrigin", () => {
    const map = createImportMap(withLibraries, { environment: "preview" });
    expect(map.imports["@acme/ui"]).toBe("https://preview.example.com/ui/main.mjs");
  });

  test("follows sliceOrigins for the same folder over assetsOrigin", () => {
    const map = createImportMap(withLibraries, { environment: "development" });
    expect(map.imports["@acme/ui"]).toBe("http://localhost:5175/main.mjs");
    expect(map.imports["@acme/ui/"]).toBe("http://localhost:5175/");
  });

  test("an exactImports key for the same specifier wins", () => {
    const derived = withLocalModules(withLibraries, { "@acme/ui": "https://local.example.test/ui.ts" });
    expect(createImportMap(derived).imports["@acme/ui"]).toBe("https://local.example.test/ui.ts");
  });
});

describe("validateManifest libraries", () => {
  const codes = (libraries: Record<string, { entry?: string }>) =>
    validateManifest(
      defineManifest({ namespace: "@acme", assetsOrigin: "https://a.example.com", libraries }),
    ).map((diagnostic) => `${diagnostic.level}:${diagnostic.code}`);

  test("accepts a single-segment name and an .mjs/.js entry", () => {
    expect(codes({ ui: {}, charts: { entry: "charts.js" }, kit: { entry: "dist/kit.mjs" } })).toEqual([]);
  });

  test("errors on an empty or multi-segment library name", () => {
    expect(codes({ "": {} })).toEqual(["error:library-name-format"]);
    expect(codes({ "ui/core": {} })).toEqual(["error:library-name-format"]);
  });

  test("warns on an entry that isn't .mjs or .js", () => {
    expect(codes({ ui: { entry: "index.ts" } })).toEqual(["warning:library-entry-extension"]);
  });
});
