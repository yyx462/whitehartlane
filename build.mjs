import { build } from "esbuild"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs"

rmSync("dist", { recursive: true, force: true })
mkdirSync("dist", { recursive: true })

const contents = readFileSync("bin/whl.ts", "utf8").replace(/^#![^\n]*\n/, "")

await build({
  stdin: { contents, resolveDir: "bin", sourcefile: "whl.ts", loader: "ts" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["node:sqlite"],
  outfile: "dist/whl.mjs",
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __whlCreateRequire } from 'node:module';\nconst require = __whlCreateRequire(import.meta.url);",
  },
  logLevel: "info",
})

chmodSync("dist/whl.mjs", 0o755)
copyFileSync("bin/usage.txt", "dist/usage.txt")
