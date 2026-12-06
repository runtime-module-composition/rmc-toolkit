import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineManifest, type RuntimeCompositionManifest } from "@rmc-toolkit/core";
import { build, type InlineConfig, type PluginOption, version } from "vite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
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

// Module Boundary hosts (RFC #13): ownedPackages: "share" routes bare imports
// of owned packages, from host files and node_modules alike, to the import
// map, so host, dependencies and slices share one React.

const hostFixture = (name: string): string =>
  fileURLToPath(new URL(`./__fixtures__/host/${name}`, import.meta.url));

const sharedManifest: RuntimeCompositionManifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
  externalDeps: [
    { name: "react", version: "19.2.8", peerDeps: false },
    { name: "react/jsx-runtime", version: "19.2.8", peerDeps: false },
    { name: "react/jsx-dev-runtime", version: "19.2.8", peerDeps: false },
    { name: "react-dom", version: "19.2.8" },
    { name: "react-dom/client", version: "19.2.8" },
  ],
  defaultPeerDeps: ["react"],
});

const REACT_INTERNALS = /__CLIENT_INTERNALS_DO_NOT_USE|ReactSharedInternals|react\.production/;

const buildHost = async (
  entry: string,
  manifest: RuntimeCompositionManifest,
  ownedPackages: "bundle" | "share" = "bundle",
): Promise<string> => {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [externalizeRuntimeComposition({ manifest, ownedPackages })],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["es"], fileName: () => "index.mjs" },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const first = outputs[0];
  if (!first || !("output" in first) || !first.output[0]) {
    throw new TypeError("Expected a build output.");
  }
  return first.output.map((chunk) => ("code" in chunk ? chunk.code : "")).join("\n");
};

describe(`real vite build (vite ${version}) of a Module Boundary host`, () => {
  // A host whose node_modules holds a React library that imports bare "react"
  // and "react-dom": the case rewriting host source to "@esm.sh/react" misses.
  let hostRoot = "";
  const uiKitHost = (): string => join(hostRoot, "main.ts");

  beforeAll(() => {
    hostRoot = mkdtempSync(join(tmpdir(), "rmc-share-host-"));
    const uiKit = join(hostRoot, "node_modules", "ui-kit");
    mkdirSync(uiKit, { recursive: true });
    writeFileSync(
      join(uiKit, "package.json"),
      JSON.stringify({ name: "ui-kit", version: "1.0.0", type: "module", main: "index.js" }),
    );
    writeFileSync(
      join(uiKit, "index.js"),
      'import { useState } from "react";\nimport { flushSync } from "react-dom";\n' +
        "export const useBadge = () => [useState(1), flushSync];\n",
    );
    writeFileSync(
      uiKitHost(),
      'import React from "react";\nimport { useBadge } from "ui-kit";\nexport const parts = [React, useBadge];\n',
    );
  });

  afterAll(() => {
    rmSync(hostRoot, { recursive: true, force: true });
  });

  test('fails a host that uses createDynamicModuleBoundary without ownedPackages: "share"', async () => {
    await expect(buildHost(hostFixture("direct-boundary.ts"), sharedManifest)).rejects.toThrowError(
      /direct-boundary\.ts uses createDynamicModuleBoundary, which renders slices inside this host's React tree/,
    );
  });

  test('builds the same host with ownedPackages: "share" without bundling React', async () => {
    const code = await buildHost(hostFixture("direct-boundary.ts"), sharedManifest, "share");

    expect(code).toMatch(/from "@esm\.sh\/react"/);
    expect(code).not.toMatch(/from "react"/);
    expect(code).not.toMatch(REACT_INTERNALS);
  });

  test("routes a node_modules dependency's bare React imports to the import map", async () => {
    const code = await buildHost(uiKitHost(), sharedManifest, "share");

    expect(code).toMatch(/from "@esm\.sh\/react"/);
    expect(code).toMatch(/from "@esm\.sh\/react-dom"/);
    expect(code).not.toMatch(/from "react(-dom)?"/);
    expect(code).not.toMatch(REACT_INTERNALS);
  });

  test("fails on a dependency's import of an owned subpath that isn't pinned, naming the importer", async () => {
    const withoutReactDomRoot: RuntimeCompositionManifest = {
      ...sharedManifest,
      externalDeps: (sharedManifest.externalDeps ?? []).filter((entry) => entry.name !== "react-dom"),
    };

    await expect(buildHost(uiKitHost(), withoutReactDomRoot, "share")).rejects.toThrowError(
      /node_modules[\\/]ui-kit[\\/]index\.js imports "react-dom", which belongs to a package the manifest shares, but "@esm\.sh\/react-dom" isn't pinned/,
    );
  });
});
