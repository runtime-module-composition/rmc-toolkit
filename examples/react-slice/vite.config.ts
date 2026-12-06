import { defineConfig } from "vite";
import { defineManifest } from "@rmc-toolkit/core";
import { createRollupExternal } from "@rmc-toolkit/vite";

const manifest = defineManifest({
  namespace: "@acme",
  assetsOrigin: "https://assets.example.com",
  externalDepsOrigin: "https://esm.sh",
  // Only pinned packages are external. Importing "@esm.sh/react" without this
  // entry fails the build instead of resolving to an unversioned CDN copy.
  externalDeps: [{ name: "react", version: "19.2.7" }],
});

export default defineConfig({
  build: {
    lib: {
      entry: ["src/index.ts"],
      formats: ["es"],
      fileName: () => "index.mjs",
    },
    rollupOptions: {
      external: createRollupExternal(manifest),
    },
  },
});
