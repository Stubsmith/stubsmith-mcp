import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/http-main.ts"],
  format: ["esm"],
  dts: false,
  sourcemap: true,
  clean: true,
  target: "node22",
  banner: { js: "#!/usr/bin/env node" },
});
