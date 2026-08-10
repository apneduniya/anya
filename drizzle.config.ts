import { defineConfig } from "drizzle-kit";

// Migrations should use Neon's DIRECT (non-pooled) endpoint; runtime uses pooled.
export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
  strict: true,
  verbose: true,
});
