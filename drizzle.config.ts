import { defineConfig } from "drizzle-kit";

// Neon's DIRECT (non-pooled) endpoint, here and at runtime alike — see
// `.env.example`'s DATABASE_URL note. This line used to end "runtime uses
// pooled", which is the advice that caused the 2026-08-21 outage; it survived
// the first pass of that fix because nothing thinks to grep a drizzle config
// for connection-pooling guidance.
export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
  strict: true,
  verbose: true,
});
