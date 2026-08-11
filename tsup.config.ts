import { copyFile, mkdir } from "node:fs/promises";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node24",
  platform: "node",
  sourcemap: true,
  clean: true,
  dts: false,
  // agent/persona/index.ts resolves the character file with a
  // `import.meta.url`-relative path — correct when tsx runs straight from
  // source (`pnpm dev`), but tsup bundles everything into one dist/index.js,
  // so that URL would otherwise resolve to a dist/anya.character.json that
  // was never created. Copy it into the same directory as the bundle so
  // `pnpm build && pnpm start` finds it exactly where the runtime code
  // expects it (verified: `pnpm build` without this copy leaves
  // dist/anya.character.json missing entirely).
  async onSuccess() {
    await mkdir("dist", { recursive: true });
    await copyFile(
      "src/agent/persona/anya.character.json",
      "dist/anya.character.json",
    );
  },
});
