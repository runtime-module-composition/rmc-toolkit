import { describe, expect, test } from "vitest";
import { withLocalModules } from "./import-map.js";
import { defineManifest } from "./manifest.js";
import { createResourceHints } from "./resource-hints.js";

const manifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
  defaultPeerDeps: ["react"],
  externalDeps: [
    { name: "react", version: "19.2.4", peerDeps: false, preload: true },
    { name: "react-dom/client", version: "19.2.4", preload: true },
    { name: "recharts", version: "2.15.0" },
  ],
  exactImports: {
    "react/jsx-runtime": { url: "https://esm.sh/react@19.2.4/jsx-runtime", preload: true },
    "lodash-es": "https://cdn.example.net/lodash-es.mjs",
  },
  environments: {
    preview: { assetsOrigin: "https://preview.example.com" },
    development: { sliceOrigins: { search: "http://localhost:5174" } },
  },
  libraries: {
    ui: { preload: true },
    charts: {},
  },
});

const hrefs = (hints: ReturnType<typeof createResourceHints>, rel: string) =>
  hints.filter((hint) => hint.rel === rel).map((hint) => hint.href);

describe("createResourceHints", () => {
  test("preconnects to every unique origin in the import map, in map order", () => {
    const hints = createResourceHints(manifest);
    expect(hrefs(hints, "preconnect")).toEqual([
      "https://assets.example.com",
      "https://esm.sh",
      "https://cdn.example.net",
    ]);
  });

  test("includes environment-specific origins", () => {
    expect(hrefs(createResourceHints(manifest, { environment: "development" }), "preconnect")).toContain(
      "http://localhost:5174",
    );
    expect(hrefs(createResourceHints(manifest, { environment: "preview" }), "preconnect")[0]).toBe(
      "https://preview.example.com",
    );
  });

  test("modulepreloads flagged entries with the exact import-map URL", () => {
    const hints = createResourceHints(manifest);
    expect(hrefs(hints, "modulepreload")).toEqual([
      "https://esm.sh/react@19.2.4",
      "https://esm.sh/react-dom@19.2.4/client?deps=react@19.2.4",
      "https://esm.sh/react@19.2.4/jsx-runtime",
      "https://assets.example.com/ui/index.mjs",
    ]);
  });

  test("never preloads unflagged or string-form entries", () => {
    const preloads = hrefs(createResourceHints(manifest), "modulepreload").join(" ");
    expect(preloads).not.toContain("recharts");
    expect(preloads).not.toContain("lodash-es");
    expect(preloads).not.toContain("/charts/");
  });

  test("a flagged library overridden by exactImports preloads the override URL", () => {
    const derived = withLocalModules(manifest, { "@acme/ui": "https://local.example.test/ui.ts" });
    expect(hrefs(createResourceHints(derived), "modulepreload")).toContain("https://local.example.test/ui.ts");
    expect(hrefs(createResourceHints(derived), "modulepreload")).not.toContain(
      "https://assets.example.com/ui/index.mjs",
    );
  });

  test("puts preconnects before modulepreloads and marks every hint crossorigin", () => {
    const hints = createResourceHints(manifest);
    const firstPreload = hints.findIndex((hint) => hint.rel === "modulepreload");
    expect(hints.slice(0, firstPreload).every((hint) => hint.rel === "preconnect")).toBe(true);
    expect(hints.slice(firstPreload).every((hint) => hint.rel === "modulepreload")).toBe(true);
    expect(hints.every((hint) => hint.crossorigin === "anonymous")).toBe(true);
  });

  test("returns only the assets preconnect for a minimal manifest", () => {
    expect(
      createResourceHints(defineManifest({ namespace: "@acme", assetsOrigin: "https://a.example.com" })),
    ).toEqual([{ rel: "preconnect", href: "https://a.example.com", crossorigin: "anonymous" }]);
  });
});
