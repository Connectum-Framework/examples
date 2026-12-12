/**
 * Process configuration, read from the environment once at startup.
 *
 * Every required variable that is missing is named in one error, so a misconfigured
 * container fails on its first line of output and not on its first request.
 *
 * @module config
 */

import { readFileSync } from "node:fs";
import type { SpiceDbConfig } from "./spicedb/client.ts";

/** Everything `src/index.ts` needs to build the server. */
export interface AppConfig {
    readonly port: number;
    readonly databaseUrl: string;
    /** `iss` the identity provider puts into its tokens. */
    readonly issuer: string;
    /** Where the identity provider publishes its signing keys. */
    readonly jwksUri: string;
    /** `aud` the tokens must carry: the identity provider's project id. */
    readonly audience: string;
    readonly spicedb: SpiceDbConfig;
    /** Serve Connect over HTTP/1.1 instead of gRPC over h2c. */
    readonly allowHTTP1: boolean;
}

const DEFAULT_PORT = 5000;

/** Reads the project id from the JSON file the identity-provider bootstrap writes. */
function audienceFromFile(path: string, read: (path: string) => string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(read(path));
    } catch (cause) {
        throw new Error(`ZITADEL_PROJECT_FILE "${path}" cannot be read as JSON: ${String(cause)}`);
    }
    const projectId = (parsed as { projectId?: unknown } | null)?.projectId;
    if (typeof projectId !== "string" || projectId === "") {
        throw new Error(`ZITADEL_PROJECT_FILE "${path}" has no string "projectId"`);
    }
    return projectId;
}

/**
 * Checks that `value` is an absolute `http:` or `https:` URL, so a malformed address is
 * named at startup and not thrown later by the client constructors, outside the
 * configuration report. The message carries the variable name only: the URL may hold
 * credentials. `new URL("spicedb:50051")` parses (scheme `spicedb:`), hence the protocol check.
 */
function httpUrl(name: string, value: string, problems: string[]): string {
    if (value !== "" && !(URL.canParse(value) && /^https?:$/.test(new URL(value).protocol))) {
        problems.push(`${name} is not an http:// or https:// URL`);
    }
    return value;
}

/**
 * Reads the configuration.
 *
 * The audience comes from `ZITADEL_AUDIENCE`, or, when that is unset, from the
 * `projectId` field of the JSON file named by `ZITADEL_PROJECT_FILE`.
 *
 * @throws Error listing every missing or malformed variable.
 */
export function configFromEnv(
    env: NodeJS.ProcessEnv = process.env,
    read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): AppConfig {
    const problems: string[] = [];
    const required = (name: string): string => {
        const value = env[name];
        if (value === undefined || value === "") {
            problems.push(`${name} is not set`);
            return "";
        }
        return value;
    };

    const databaseUrl = required("DATABASE_URL");
    const issuer = required("ZITADEL_ISSUER");
    const jwksUri = httpUrl("ZITADEL_JWKS_URI", required("ZITADEL_JWKS_URI"), problems);
    const endpoint = httpUrl("SPICEDB_ENDPOINT", required("SPICEDB_ENDPOINT"), problems);
    const presharedKey = required("SPICEDB_PRESHARED_KEY");

    let audience = env.ZITADEL_AUDIENCE ?? "";
    if (audience === "") {
        const file = env.ZITADEL_PROJECT_FILE ?? "";
        if (file === "") {
            problems.push("neither ZITADEL_AUDIENCE nor ZITADEL_PROJECT_FILE is set");
        } else {
            try {
                audience = audienceFromFile(file, read);
            } catch (error) {
                problems.push((error as Error).message);
            }
        }
    }

    // `Number(" ")` is 0, so a blank override would pass the range check and bind an
    // ephemeral port. Only decimal digits are a port; an unset or empty PORT keeps the default.
    const rawPort = env.PORT ?? "";
    const port = rawPort === "" ? DEFAULT_PORT : /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        problems.push(`PORT "${rawPort}" is not a port number`);
    }

    if (problems.length > 0) {
        throw new Error(`invalid configuration:\n- ${problems.join("\n- ")}`);
    }
    return {
        port,
        databaseUrl,
        issuer,
        jwksUri,
        audience,
        spicedb: { endpoint, presharedKey },
        allowHTTP1: env.ALLOW_HTTP1 === "true" || env.ALLOW_HTTP1 === "1",
    };
}
