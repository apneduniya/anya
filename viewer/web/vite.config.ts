import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Explicit and absolute, not left to default resolution: this config is
// invoked as `vite --config web/vite.config.ts` from the `viewer/` cwd
// (package.json's own scripts), and Vite's default root is the process cwd,
// not this file's own directory — left implicit, that mismatch 404s on `/`
// because it looks for `index.html` at `viewer/index.html`, not
// `viewer/web/index.html`. Confirmed live before adding this.
const webDir = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: webDir,
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 4781,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.VIEWER_PORT ?? "4780"}`,
      },
    },
  },
});
