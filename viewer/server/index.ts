/**
 * Entry point. Bound to 127.0.0.1 only, never 0.0.0.0 — this serves real
 * private chat content and PII straight out of the database with no
 * authentication at all, which is fine for a tool one person runs on their
 * own machine and never fine for anything reachable over a network. See
 * README.md before doing anything else with this.
 */
import { serve } from "@hono/node-server";
import { app } from "./routes.js";

const port = Number(process.env.VIEWER_PORT ?? "4780");

if (!process.env.DATABASE_URL && !process.env.MOCK_DATABASE_URL) {
  process.stderr.write(
    "Neither DATABASE_URL nor MOCK_DATABASE_URL is set in viewer/.env — nothing to view. See README.md.\n",
  );
  process.exit(1);
}

serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
  process.stdout.write(
    `anya-viewer API listening on http://127.0.0.1:${info.port} (localhost only)\n`,
  );
});
