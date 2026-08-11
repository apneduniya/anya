import { copyFile, mkdir, readdir } from "node:fs/promises";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node24",
  platform: "node",
  sourcemap: true,
  clean: true,
  dts: false,
  // agent/persona/index.ts and agent/persona/stickers/manifest.ts both
  // resolve their asset files with an `import.meta.url`-relative path —
  // correct when tsx runs straight from source (`pnpm dev`), but tsup
  // bundles everything into one dist/index.js, so those URLs would
  // otherwise resolve to dist/*.{json,webp} files that were never created.
  // Copy every such asset into the same directory as the bundle so
  // `pnpm build && pnpm start` finds them exactly where the runtime code
  // expects them (verified: `pnpm build` without this copy leaves
  // dist/anya.character.json and every dist/*.webp missing entirely).
  async onSuccess() {
    await mkdir("dist", { recursive: true });
    await copyFile(
      "src/agent/persona/anya.character.json",
      "dist/anya.character.json",
    );
    const stickerDir = "src/agent/persona/stickers";
    for (const fileName of await readdir(stickerDir)) {
      if (fileName.endsWith(".webp")) {
        await copyFile(`${stickerDir}/${fileName}`, `dist/${fileName}`);
      }
    }
  },
});
