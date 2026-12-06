import { fileURLToPath } from "node:url";
import { defineManifest, type RuntimeCompositionManifest } from "@rmc-toolkit/core";
import { build, type InlineConfig, type PluginOption, version } from "vite";
import { describe, expect, test } from "vitest";
import { createRollupExternal, externalizeRuntimeComposition } from "./index.js";

// Runs real `vite build`s (Rollup on Vite 7, Rolldown on Vite 8) against a
// fixture slice, so the bundled-import checks are verified in the bundler
// itself rather than by calling plugin hooks directly.

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./__fixtures__/slice/${name}`, import.meta.url));

const baseManifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  exactImports: { "@esm.sh/react": "https://esm.sh/react@19.2.8" },
});

const withRuntimeKeys: RuntimeCompositionManifest = {
  ...baseManifest,
  exactImports: {
    ...baseManifest.exactImports,
    "react/jsx-runtime": "https://esm.sh/react@19.2.8/jsx-runtime",
    "react/jsx-dev-runtime": "https://esm.sh/react@19.2.8/jsx-dev-runtime",
  },
};

type Mode = "createRollupExternal" | "externalizeRuntimeComposition";

const buildSlice = async (
  entry: string,
  manifest: RuntimeCompositionManifest,
  mode: Mode,
): Promise<string> => {
  const plugins: PluginOption[] =
    mode === "externalizeRuntimeComposition"
      ? [externalizeRuntimeComposition({ manifest, bundledImports: "error" })]
      : [];
  const config: InlineConfig = {
    configFile: false,
    logLevel: "silent",
    plugins,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      minify: false,
      lib: { entry: fixture(entry), formats: ["es"], fileName: () => "index.mjs" },
      rollupOptions:
        mode === "createRollupExternal" ? { external: createRollupExternal(manifest) } : {},
    },
  };
  const result = await build(config);
  const outputs = Array.isArray(result) ? result : [result];
  const first = outputs[0];
  if (!first || !("output" in first) || !first.output[0]) {
    throw new TypeError("Expected a build output.");
  }
  return first.output[0].code;
};

describe.each<Mode>(["createRollupExternal", "externalizeRuntimeComposition"])(
  `real vite build (vite ${version}) with %s`,
  (mode) => {
    test("fails on a bare import of an owned package", async () => {
      await expect(buildSlice("bare.ts", baseManifest, mode)).rejects.toThrowError(
        /imports "react", which the manifest owns as "@esm\.sh\/react"/,
      );
    });

    test("fails on a compiler-injected jsx runtime that isn't pinned", async () => {
      await expect(buildSlice("jsx.tsx", baseManifest, mode)).rejects.toThrowError(
        // Vitest runs with NODE_ENV=test, so Vite emits the dev runtime.
        /needs "react\/jsx(-dev)?-runtime" \(added by the JSX compiler\)/,
      );
    });

    test("fails on an unpinned prefixed import", async () => {
      await expect(buildSlice("unpinned.ts", baseManifest, mode)).rejects.toThrowError(
        /"@esm\.sh\/react-dom\/client", which isn't pinned/,
      );
    });

    test("builds a correctly pinned JSX slice without bundling React", async () => {
      const code = await buildSlice("jsx.tsx", withRuntimeKeys, mode);

      expect(code).toMatch(/from "@esm\.sh\/react"/);
      expect(code).toMatch(/from "react\/jsx(-dev)?-runtime"/);
      expect(code).not.toMatch(/react\.production|ReactSharedInternals/);
    });
  },
);

describe(`real vite build (vite ${version}) of a host with externalizeRuntimeComposition defaults`, () => {
  test("lets host code bundle its own copy of an owned package", async () => {
    const result = await build({
      configFile: false,
      logLevel: "silent",
      plugins: [externalizeRuntimeComposition({ manifest: baseManifest })],
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: {
        write: false,
        minify: false,
        lib: { entry: fixture("bare.ts"), formats: ["es"], fileName: () => "index.mjs" },
      },
    });
    const outputs = Array.isArray(result) ? result : [result];
    const first = outputs[0];
    if (!first || !("output" in first) || !first.output[0]) {
      throw new TypeError("Expected a build output.");
    }

    expect(first.output[0].code).not.toMatch(/from "react"/);
  });
});
