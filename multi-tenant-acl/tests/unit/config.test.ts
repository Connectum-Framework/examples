/**
 * Startup configuration: a missing variable stops the process with every
 * problem named, and the audience can come from the bootstrap's project file.
 *
 * @module tests/unit/config
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configFromEnv } from "../../src/config.ts";

const COMPLETE = {
    DATABASE_URL: "postgresql://u:p@db:5432/app",
    ZITADEL_ISSUER: "http://zitadel:8080",
    ZITADEL_JWKS_URI: "http://zitadel:8080/oauth/v2/keys",
    ZITADEL_AUDIENCE: "project-1",
    SPICEDB_ENDPOINT: "http://spicedb:50051",
    SPICEDB_PRESHARED_KEY: "key",
};

const neverRead = (path: string): string => {
    throw new Error(`unexpected read of ${path}`);
};

describe("configFromEnv", () => {
    it("reads a complete environment and defaults the port and the transport", () => {
        assert.deepEqual(configFromEnv(COMPLETE, neverRead), {
            port: 5000,
            databaseUrl: COMPLETE.DATABASE_URL,
            issuer: COMPLETE.ZITADEL_ISSUER,
            jwksUri: COMPLETE.ZITADEL_JWKS_URI,
            audience: "project-1",
            spicedb: { endpoint: COMPLETE.SPICEDB_ENDPOINT, presharedKey: "key" },
            allowHTTP1: false,
        });
    });

    it("names every missing required variable in one error", () => {
        assert.throws(
            () => configFromEnv({ ZITADEL_AUDIENCE: "p" }, neverRead),
            (error: Error) =>
                [
                    "DATABASE_URL",
                    "ZITADEL_ISSUER",
                    "ZITADEL_JWKS_URI",
                    "SPICEDB_ENDPOINT",
                    "SPICEDB_PRESHARED_KEY",
                ].every((name) => error.message.includes(`${name} is not set`)),
        );
    });

    it("treats an empty variable as missing", () => {
        assert.throws(() => configFromEnv({ ...COMPLETE, ZITADEL_ISSUER: "" }, neverRead), /ZITADEL_ISSUER is not set/);
    });

    it("refuses to start without an audience source", () => {
        const { ZITADEL_AUDIENCE: _omitted, ...withoutAudience } = COMPLETE;
        assert.throws(
            () => configFromEnv(withoutAudience, neverRead),
            /neither ZITADEL_AUDIENCE nor ZITADEL_PROJECT_FILE/,
        );
    });

    it("takes the audience from the project file when ZITADEL_AUDIENCE is unset", () => {
        const { ZITADEL_AUDIENCE: _omitted, ...withoutAudience } = COMPLETE;
        const config = configFromEnv({ ...withoutAudience, ZITADEL_PROJECT_FILE: "/run/project.json" }, (path) => {
            assert.equal(path, "/run/project.json");
            return JSON.stringify({ projectId: "from-file" });
        });
        assert.equal(config.audience, "from-file");
    });

    it("prefers ZITADEL_AUDIENCE over the file", () => {
        const config = configFromEnv({ ...COMPLETE, ZITADEL_PROJECT_FILE: "/run/project.json" }, neverRead);
        assert.equal(config.audience, "project-1");
    });

    for (const [name, content] of [
        ["not JSON", "oops"],
        ["JSON without projectId", "{}"],
        ["JSON with a non-string projectId", '{"projectId": 7}'],
    ] as const) {
        it(`refuses a project file that is ${name}`, () => {
            const { ZITADEL_AUDIENCE: _omitted, ...withoutAudience } = COMPLETE;
            assert.throws(
                () => configFromEnv({ ...withoutAudience, ZITADEL_PROJECT_FILE: "/run/project.json" }, () => content),
                /ZITADEL_PROJECT_FILE/,
            );
        });
    }

    it("refuses a file that cannot be read", () => {
        const { ZITADEL_AUDIENCE: _omitted, ...withoutAudience } = COMPLETE;
        assert.throws(
            () =>
                configFromEnv({ ...withoutAudience, ZITADEL_PROJECT_FILE: "/missing.json" }, () => {
                    throw new Error("ENOENT");
                }),
            /ZITADEL_PROJECT_FILE "\/missing.json" cannot be read/,
        );
    });

    it("reads PORT and ALLOW_HTTP1", () => {
        const config = configFromEnv({ ...COMPLETE, PORT: "5051", ALLOW_HTTP1: "true" }, neverRead);
        assert.equal(config.port, 5051);
        assert.equal(config.allowHTTP1, true);
    });

    for (const port of ["abc", "-1", "70000", "50.5"]) {
        it(`refuses PORT "${port}"`, () => {
            assert.throws(() => configFromEnv({ ...COMPLETE, PORT: port }, neverRead), /PORT/);
        });
    }
});
