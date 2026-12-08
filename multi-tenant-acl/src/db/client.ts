/**
 * Drizzle client over postgres.js. `buildServer` receives a {@link Db}, so the
 * services never read the environment themselves.
 *
 * @module db/client
 */

import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema.ts";

/** Database handle bound to the application schema. */
export type Db = PostgresJsDatabase<typeof schema>;

/** A transaction handle; has the same query methods as {@link Db}. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Opens a pool for `url`. postgres.js connects lazily, on the first query. */
export function createDb(url: string): Db {
    return drizzle(url, { schema });
}
