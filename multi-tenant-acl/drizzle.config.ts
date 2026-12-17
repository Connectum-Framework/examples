/**
 * drizzle-kit config: `pnpm db:generate` writes versioned SQL from
 * `src/db/schema.ts` into `drizzle/`; `pnpm db:migrate` applies it to
 * `DATABASE_URL`.
 *
 * @module drizzle.config
 */

import { defineConfig } from "drizzle-kit";

export default defineConfig({
    dialect: "postgresql",
    schema: "./src/db/schema.ts",
    out: "./drizzle",
    dbCredentials: {
        url: process.env.DATABASE_URL ?? "postgresql://taskboard:taskboard@localhost:5432/taskboard",
    },
});
