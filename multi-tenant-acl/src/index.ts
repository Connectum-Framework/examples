/**
 * Entry point: reads the configuration, connects, and serves.
 *
 * A missing or malformed variable stops the process before anything is opened,
 * with every problem named. The database pool and the SpiceDB transport connect
 * lazily, and the identity provider's keys are fetched when the first token
 * arrives, so the server can start (and answer health checks) before its
 * dependencies are up; calls that need them fail until they are.
 *
 * @module index
 */

import { healthcheckManager, ServingStatus } from "@connectum/healthcheck";
import { configFromEnv } from "./config.ts";
import { createDb } from "./db/client.ts";
import { buildServer } from "./server.ts";
import { createSpiceDb, createSpiceDbTransport } from "./spicedb/client.ts";

let config: ReturnType<typeof configFromEnv>;
try {
    config = configFromEnv();
} catch (error) {
    console.error((error as Error).message);
    process.exit(1);
}

const server = buildServer({
    db: createDb(config.databaseUrl),
    spicedb: createSpiceDb(createSpiceDbTransport(config.spicedb)),
    jwksUri: config.jwksUri,
    issuer: config.issuer,
    audience: config.audience,
    port: config.port,
    allowHTTP1: config.allowHTTP1,
});

server.on("start", () => console.log("taskboard starting"));
server.on("ready", () => {
    healthcheckManager.update(ServingStatus.SERVING);
    console.log(`taskboard ready on ${server.address?.address}:${server.address?.port}`);
});
server.on("stop", () => console.log("taskboard stopped"));
server.on("error", (error: unknown) => {
    console.error("taskboard error:", error);
    process.exitCode = 1;
});

await server.start();
