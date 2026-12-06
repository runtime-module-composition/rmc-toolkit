import { defineManifest, withLocalModules } from "@rmc-toolkit/core";
import type { Plugin } from "vite";
import { describe, expect, test } from "vitest";
import {
  buildLocalImportMapScript,
  createRollupExternal,
  defineSliceBuild,
  externalizeRuntimeComposition,
  includeHostedImportMap,
  includeRuntimeImportMap,
  runtimeComposition,
} from "./index.js";

const manifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
  environments: {
    development: {
      sliceOrigins: {
        search: "http://localhost:5174",
      },
    },
  },
});

describe("vite adapter", () => {
  test("includes the import map in transformed HTML", () => {
    const plugin = includeRuntimeImportMap({
      manifest,
      environment: "development",
    });

    if (typeof plugin.transformIndexHtml !== "function") {
      throw new TypeError("Expected transformIndexHtml to be a function.");
    }

    const transformIndexHtml = plugin.transformIndexHtml as (
      html: string,
    ) => string;
    const html = transformIndexHtml("<html><head></head><body></body></html>");

    expect(html).toContain('<script type="importmap" data-runtime-module-composition>');
    expect(html).toContain('"@acme/":"https://assets.example.com/"');
    expect(html).not.toContain('"@esm.sh/":');
    expect(html).toContain('"@acme/search/":"http://localhost:5174/"');
    expect(html).toContain("</head>");
  });

  test("can disable import map HTML generation in the combined plugin list", () => {
    const plugins = runtimeComposition({
      manifest,
      includeImportMap: false,
    });

    expect(plugins.map((plugin) => plugin.name)).toEqual([
      "runtime-module-composition-externalize",
    ]);
  });

  test("re-exports defineSliceBuild from the public barrel", () => {
    const config = defineSliceBuild({
      mode: "development",
      devPort: 5301,
      sliceName: "react-app",
      entry: "src/index.ts",
    });

    expect(config).toEqual({ server: { port: 5301 } });
  });
});

describe("externalizeRuntimeComposition dev-server resolution", () => {
  test("build mode returns the bare specifier unchanged (existing, verified-working behavior)", () => {
    const plugin = externalizeRuntimeComposition({
      manifest: {
        ...manifest,
        externalDeps: [{ name: "react", version: "19.2.4" }],
      },
      environment: "development",
    });

    if (typeof plugin.configResolved !== "function") {
      throw new TypeError("Expected configResolved to be a function.");
    }
    (plugin.configResolved as (config: { command: string }) => void)({
      command: "build",
    });

    if (typeof plugin.resolveId !== "function") {
      throw new TypeError("Expected resolveId to be a function.");
    }
    const result = (plugin.resolveId as (source: string) => unknown)(
      "@esm.sh/react",
    );

    expect(result).toEqual({ id: "@esm.sh/react", external: true });
  });

  test("dev server mode resolves to the real URL instead of the bare specifier", () => {
    const plugin = externalizeRuntimeComposition({
      manifest: {
        ...manifest,
        externalDeps: [{ name: "react", version: "19.2.4" }],
      },
      environment: "development",
    });

    if (typeof plugin.configResolved !== "function") {
      throw new TypeError("Expected configResolved to be a function.");
    }
    (plugin.configResolved as (config: { command: string }) => void)({
      command: "serve",
    });

    if (typeof plugin.resolveId !== "function") {
      throw new TypeError("Expected resolveId to be a function.");
    }
    const result = (plugin.resolveId as (source: string) => unknown)(
      "@esm.sh/react",
    );

    expect(result).toEqual({
      id: "https://esm.sh/react@19.2.4",
      external: true,
    });
  });

  test("dev server mode resolves a subpath entry to its own real URL, not the catch-all prefix", () => {
    const plugin = externalizeRuntimeComposition({
      manifest: {
        ...manifest,
        externalDeps: [{ name: "react-dom/client", version: "19.2.4" }],
      },
      environment: "development",
    });

    if (typeof plugin.configResolved !== "function") {
      throw new TypeError("Expected configResolved to be a function.");
    }
    (plugin.configResolved as (config: { command: string }) => void)({
      command: "serve",
    });

    if (typeof plugin.resolveId !== "function") {
      throw new TypeError("Expected resolveId to be a function.");
    }
    const result = (plugin.resolveId as (source: string) => unknown)(
      "@esm.sh/react-dom/client",
    );

    expect(result).toEqual({
      id: "https://esm.sh/react-dom@19.2.4/client",
      external: true,
    });
  });

  test("resolveId still returns null for a non-external specifier in dev server mode", () => {
    const plugin = externalizeRuntimeComposition({
      manifest,
      environment: "development",
    });

    if (typeof plugin.configResolved !== "function") {
      throw new TypeError("Expected configResolved to be a function.");
    }
    (plugin.configResolved as (config: { command: string }) => void)({
      command: "serve",
    });

    if (typeof plugin.resolveId !== "function") {
      throw new TypeError("Expected resolveId to be a function.");
    }
    const result = (plugin.resolveId as (source: string) => unknown)("lodash");

    expect(result).toBeNull();
  });

  test("resolveId returns a same-origin override URL as external in dev server mode", () => {
    const derived = withLocalModules(manifest, {
      "@acme/search/index.mjs": "https://local.example.test:3000/repos/search/src/index.tsx",
    });
    const plugin = externalizeRuntimeComposition({ manifest: derived, environment: "development" });
    (plugin.configResolved as (config: { command: string }) => void)({ command: "serve" });
    const result = (plugin.resolveId as (source: string) => unknown)("@acme/search/index.mjs");
    expect(result).toEqual({
      id: "https://local.example.test:3000/repos/search/src/index.tsx",
      external: true,
    });
  });
});

type MockRequest = {
  url?: string;
  method?: string;
};

type MockResponse = {
  setHeader: (name: string, value: string) => void;
  end: (chunk: string) => void;
};

type MockNext = (err?: unknown) => void;

type MockHandler = (req: MockRequest, res: MockResponse, next: MockNext) => void;

type MockMiddlewareUse = (path: string, handler: MockHandler) => void;

const createMockServer = () => {
  const middlewares: Array<{
    path: string;
    handler: MockHandler;
  }> = [];

  const use: MockMiddlewareUse = (path, handler) => {
    middlewares.push({ path, handler });
  };

  return { server: { middlewares: { use } }, middlewares };
};

describe("includeHostedImportMap", () => {
  test("buildLocalImportMapScript overrides only the local slice's origin", () => {
    const script = buildLocalImportMapScript(manifest, {
      name: "search",
      port: 5173,
    });

    expect(script).toContain('"@acme/search/":"http://localhost:5173/"');
    expect(script).toContain('"@acme/":"https://assets.example.com/"');
  });

  test("buildLocalImportMapScript formats a full origin when given", () => {
    const script = buildLocalImportMapScript(manifest, {
      name: "search",
      origin: "https://local.example.test:3000",
    });

    expect(script).toContain('"@acme/search/":"https://local.example.test:3000/"');
  });

  test("buildLocalImportMapScript throws on an origin that is not an absolute http(s) URL", () => {
    expect(() => buildLocalImportMapScript(manifest, { name: "search", origin: "localhost:3000" })).toThrow(
      /search/,
    );
    expect(() => buildLocalImportMapScript(manifest, { name: "search", origin: "" })).toThrow(/search/);
  });

  test("buildLocalImportMapScript for a non-default environment keeps that environment's assets origin", () => {
    const previewManifest = defineManifest({
      namespace: "@acme",
      assetsOrigin: "https://assets.example.com",
      environments: { preview: { assetsOrigin: "https://assets.preview.example.com" } },
    });
    const script = buildLocalImportMapScript(
      previewManifest,
      { name: "search", origin: "https://local.example.test:3000" },
      "preview",
    );

    expect(script).toContain('"@acme/search/":"https://local.example.test:3000/"');
    expect(script).toContain('"@acme/":"https://assets.preview.example.com/"');
  });

  test("buildLocalImportMapScript throws when neither port nor origin is given", () => {
    expect(() => buildLocalImportMapScript(manifest, { name: "search" })).toThrow(
      /port or origin/,
    );
  });

  test("serves the import map for the requested environment", () => {
    const previewManifest = defineManifest({
      namespace: "@acme",
      assetsOrigin: "https://assets.example.com",
      environments: {
        preview: { assetsOrigin: "https://assets.preview.example.com" },
      },
    });
    const [plugin] = includeHostedImportMap({
      manifest: previewManifest,
      environment: "preview",
    });
    const { server, middlewares } = createMockServer();

    if (!plugin || typeof plugin.configureServer !== "function") {
      throw new TypeError("Expected configureServer to be a function.");
    }
    (plugin.configureServer as unknown as (server: unknown) => void)(server);

    let body = "";
    const res: MockResponse = {
      setHeader: () => {},
      end: (chunk) => {
        body = chunk;
      },
    };
    middlewares[0]?.handler({ url: "/", method: "GET" }, res, () => {});

    expect(body).toContain('"@acme/":"https://assets.preview.example.com/"');
  });

  test("serves the generated script from the default middleware path", () => {
    const [plugin] = includeHostedImportMap({ manifest });
    const { server, middlewares } = createMockServer();

    if (!plugin || typeof plugin.configureServer !== "function") {
      throw new TypeError("Expected configureServer to be a function.");
    }
    (plugin.configureServer as unknown as (server: unknown) => void)(server);

    expect(middlewares).toHaveLength(1);
    expect(middlewares[0]?.path).toBe("/js/importmap.js");

    const headers: Record<string, string> = {};
    let body = "";
    const res: MockResponse = {
      setHeader: (name, value) => {
        headers[name] = value;
      },
      end: (chunk) => {
        body = chunk;
      },
    };
    // Connect strips the matched mount path from req.url before invoking the
    // handler, so an exact match to the mounted path shows up as "/" here.
    middlewares[0]?.handler({ url: "/", method: "GET" }, res, () => {});

    expect(headers["Content-Type"]).toBe("text/javascript");
    expect(body).toContain('"@acme/":"https://assets.example.com/"');
  });

  test("serves a withLocalModules override in the hosted script", () => {
    const url = "https://local.example.test:3000/repos/search/src/index.tsx";
    const [plugin] = includeHostedImportMap({
      manifest: withLocalModules(manifest, { "@acme/search/index.mjs": url }),
    });
    const { server, middlewares } = createMockServer();

    if (!plugin || typeof plugin.configureServer !== "function") {
      throw new TypeError("Expected configureServer to be a function.");
    }
    (plugin.configureServer as unknown as (server: unknown) => void)(server);

    let body = "";
    const res: MockResponse = {
      setHeader: () => {},
      end: (chunk) => {
        body = chunk;
      },
    };
    middlewares[0]?.handler({ url: "/", method: "GET" }, res, () => {});

    expect(body).toContain(`"@acme/search/index.mjs":"${url}"`);
  });

  test("uses a custom middleware path when provided", () => {
    const [plugin] = includeHostedImportMap({ manifest, path: "/custom.js" });
    const { server, middlewares } = createMockServer();

    if (!plugin || typeof plugin.configureServer !== "function") {
      throw new TypeError("Expected configureServer to be a function.");
    }
    (plugin.configureServer as unknown as (server: unknown) => void)(server);

    expect(middlewares[0]?.path).toBe("/custom.js");
  });

  test("applies the localSlice override when serving the script", () => {
    const [plugin] = includeHostedImportMap({
      manifest,
      localSlice: { name: "search", port: 5173 },
    });
    const { server, middlewares } = createMockServer();

    if (!plugin || typeof plugin.configureServer !== "function") {
      throw new TypeError("Expected configureServer to be a function.");
    }
    (plugin.configureServer as unknown as (server: unknown) => void)(server);

    let body = "";
    const res: MockResponse = {
      setHeader: () => {},
      end: (chunk) => {
        body = chunk;
      },
    };
    middlewares[0]?.handler({ url: "/", method: "GET" }, res, () => {});

    expect(body).toContain('"@acme/search/":"http://localhost:5173/"');
  });

  test("calls next() instead of end() for a method other than GET/HEAD", () => {
    const [plugin] = includeHostedImportMap({ manifest });
    const { server, middlewares } = createMockServer();

    if (!plugin || typeof plugin.configureServer !== "function") {
      throw new TypeError("Expected configureServer to be a function.");
    }
    (plugin.configureServer as unknown as (server: unknown) => void)(server);

    let nextCalled = false;
    let endCalled = false;
    const res: MockResponse = {
      setHeader: () => {},
      end: () => {
        endCalled = true;
      },
    };
    // Exact-path match ("/"), but a POST — should fall through, not respond.
    middlewares[0]?.handler({ url: "/", method: "POST" }, res, () => {
      nextCalled = true;
    });

    expect(nextCalled).toBe(true);
    expect(endCalled).toBe(false);
  });

  test("calls next() instead of end() when the matched path is a prefix-extended variant", () => {
    const [plugin] = includeHostedImportMap({ manifest });
    const { server, middlewares } = createMockServer();

    if (!plugin || typeof plugin.configureServer !== "function") {
      throw new TypeError("Expected configureServer to be a function.");
    }
    (plugin.configureServer as unknown as (server: unknown) => void)(server);

    let nextCalled = false;
    let endCalled = false;
    const res: MockResponse = {
      setHeader: () => {},
      end: () => {
        endCalled = true;
      },
    };
    // Connect mounts by prefix and strips the matched portion from req.url,
    // so "/js/importmap.js.map" and "/js/importmap.js/anything" show up
    // inside the handler as "/.map" and "/anything" respectively (confirmed
    // against the real `connect` package that Vite bundles). Neither is the
    // exact mounted endpoint, so both must fall through via next().
    middlewares[0]?.handler({ url: "/.map", method: "GET" }, res, () => {
      nextCalled = true;
    });

    expect(nextCalled).toBe(true);
    expect(endCalled).toBe(false);
  });

  test("includes the ordering-safety HTML transform plugin, restricted to dev", () => {
    const [, htmlTransformPlugin] = includeHostedImportMap({ manifest });

    expect(htmlTransformPlugin?.apply).toBe("serve");
    expect(typeof htmlTransformPlugin?.transformIndexHtml).toBe("function");
  });

  test("the HTML transform plugin repositions the importmap script tag to the front of <head> and appends ?dev", () => {
    const [, htmlTransformPlugin] = includeHostedImportMap({ manifest });

    if (typeof htmlTransformPlugin?.transformIndexHtml !== "function") {
      throw new TypeError("Expected transformIndexHtml to be a function.");
    }
    const transformIndexHtml = htmlTransformPlugin.transformIndexHtml as (
      html: string,
    ) => string;

    const html =
      "<html><head><title>t</title>" +
      '<script data-src-type="importmap" src="/js/importmap.js"></script>' +
      "</head><body></body></html>";

    const result = transformIndexHtml(html);

    expect(result.indexOf('src="/js/importmap.js?dev"')).toBeLessThan(
      result.indexOf("<title>"),
    );
  });
});

type TestLogger = { warnOnce: (message: string) => void };
type ConfigResolvedHook = (config: { command: string; logger: TestLogger }) => void;
type ResolveIdHook = (
  this: { error: (message: string) => never },
  source: string,
  importer?: string,
) => unknown;

const pinnedManifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
  externalDeps: [{ name: "react", version: "19.2.4" }],
});

const invalidManifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "assets.example.com",
});

const SLICE_IMPORTER = "/repo/slice/src/Card.tsx";

const runConfigResolved = (
  plugin: Plugin,
  command = "build",
): { warnings: string[] } => {
  const warnings: string[] = [];
  if (typeof plugin.configResolved !== "function") {
    throw new TypeError("Expected configResolved to be a function.");
  }
  (plugin.configResolved as unknown as ConfigResolvedHook)({
    command,
    logger: { warnOnce: (message) => warnings.push(message) },
  });
  return { warnings };
};

const callResolveId = (plugin: Plugin, source: string, importer?: string): unknown => {
  if (typeof plugin.resolveId !== "function") {
    throw new TypeError("Expected resolveId to be a function.");
  }
  const context = {
    error: (message: string): never => {
      throw new Error(message);
    },
  };
  return (plugin.resolveId as unknown as ResolveIdHook).call(context, source, importer);
};

describe("manifest validation in plugins", () => {
  test("creating a plugin with an invalid manifest does not throw; configResolved does", () => {
    const plugin = externalizeRuntimeComposition({ manifest: invalidManifest });

    expect(() => runConfigResolved(plugin)).toThrowError(/\[rmc\] assets-origin-url/);
  });

  test("includeRuntimeImportMap fails on manifest errors in configResolved", () => {
    const plugin = includeRuntimeImportMap({ manifest: invalidManifest });

    expect(() => runConfigResolved(plugin)).toThrowError(/assets-origin-url/);
  });

  test("includeHostedImportMap fails on manifest errors in configResolved", () => {
    const [plugin] = includeHostedImportMap({ manifest: invalidManifest });
    if (!plugin) {
      throw new TypeError("Expected a plugin.");
    }

    expect(() => runConfigResolved(plugin, "serve")).toThrowError(/assets-origin-url/);
  });

  test("logs each manifest warning once when runtimeComposition runs two plugins", () => {
    const seen = new Set<string>();
    const logger = { warnOnce: (message: string) => seen.add(message) };
    for (const plugin of runtimeComposition({ manifest: { ...pinnedManifest, namespace: "acme" } })) {
      (plugin.configResolved as unknown as ConfigResolvedHook)({ command: "build", logger });
    }

    expect([...seen].filter((m) => m.includes("namespace-format"))).toHaveLength(1);
  });

  test("logs manifest warnings through Vite's logger instead of throwing", () => {
    const plugin = includeRuntimeImportMap({
      manifest: { ...pinnedManifest, namespace: "acme" },
    });

    const { warnings } = runConfigResolved(plugin);

    expect(warnings).toContainEqual(expect.stringMatching(/\[rmc\] namespace-format/));
  });
});

describe("externalizeRuntimeComposition bundled-import checks (opt-in)", () => {
  test.each(["build", "serve"])("fails on a bare import of an owned package (%s)", (command) => {
    const plugin = externalizeRuntimeComposition({ manifest: pinnedManifest, bundledImports: "error" });
    runConfigResolved(plugin, command);

    expect(() => callResolveId(plugin, "react", SLICE_IMPORTER)).toThrowError(
      /Card\.tsx imports "react", which the manifest owns as "@esm\.sh\/react"/,
    );
  });

  test("fails on an unpinned prefixed import", () => {
    const plugin = externalizeRuntimeComposition({ manifest: pinnedManifest, bundledImports: "error" });
    runConfigResolved(plugin);

    expect(() => callResolveId(plugin, "@esm.sh/react-dom/client", SLICE_IMPORTER)).toThrowError(
      /"@esm\.sh\/react-dom\/client", which isn't pinned/,
    );
  });

  test("fails on a compiler-injected jsx runtime that isn't pinned", () => {
    const plugin = externalizeRuntimeComposition({ manifest: pinnedManifest, bundledImports: "error" });
    runConfigResolved(plugin);

    expect(() => callResolveId(plugin, "react/jsx-runtime", SLICE_IMPORTER)).toThrowError(
      /needs "react\/jsx-runtime" \(added by the JSX compiler\)/,
    );
  });

  test("ignores imports from node_modules and imports without an importer", () => {
    const plugin = externalizeRuntimeComposition({ manifest: pinnedManifest, bundledImports: "error" });
    runConfigResolved(plugin);

    expect(callResolveId(plugin, "react", "/repo/node_modules/lib/index.js")).toBeNull();
    expect(callResolveId(plugin, "react")).toBeNull();
  });

  test.each(["build", "serve"])(
    "is off by default, so host code may import its own framework (%s)",
    (command) => {
      const plugin = externalizeRuntimeComposition({ manifest: pinnedManifest });
      runConfigResolved(plugin, command);

      expect(callResolveId(plugin, "react", "/repo/host/src/main.tsx")).toBeNull();
      expect(callResolveId(plugin, "react/jsx-runtime", "/repo/host/src/main.tsx")).toBeNull();
    },
  );

  test("runtimeComposition() leaves the check off by default and passes the option through", () => {
    const [defaulted] = runtimeComposition({ manifest: pinnedManifest, includeImportMap: false });
    const [optedIn] = runtimeComposition({
      manifest: pinnedManifest,
      includeImportMap: false,
      bundledImports: "error",
    });
    if (!defaulted || !optedIn) {
      throw new TypeError("Expected the externalize plugin.");
    }
    runConfigResolved(defaulted);
    runConfigResolved(optedIn);

    expect(callResolveId(defaulted, "react", "/repo/host/src/main.tsx")).toBeNull();
    expect(() => callResolveId(optedIn, "react", SLICE_IMPORTER)).toThrowError(/owns as "@esm\.sh\/react"/);
  });

  test("still externalizes pinned specifiers", () => {
    const plugin = externalizeRuntimeComposition({ manifest: pinnedManifest, bundledImports: "error" });
    runConfigResolved(plugin);

    expect(callResolveId(plugin, "@esm.sh/react", SLICE_IMPORTER)).toEqual({
      id: "@esm.sh/react",
      external: true,
    });
  });
});

describe("createRollupExternal", () => {
  test("returns the core matcher, including bundled-import checks", () => {
    const external = createRollupExternal(pinnedManifest);

    expect(external("@esm.sh/react", SLICE_IMPORTER, false)).toBe(true);
    expect(() => external("react", SLICE_IMPORTER, false)).toThrowError(/owns as "@esm\.sh\/react"/);
  });

  test("passes matcher options through", () => {
    const external = createRollupExternal(pinnedManifest, { bundledImports: "off" });

    expect(external("react", SLICE_IMPORTER, false)).toBe(false);
  });
});
