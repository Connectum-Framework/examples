/**
 * The real composition root: `buildServer` is called with the clients the process uses,
 * not with fakes. The database pool and the SpiceDB transport connect lazily, so nothing
 * needs to be running, and the server is built but never started.
 *
 * What these tests catch: a build that accepts a business method nobody declared an
 * access rule for would start a server with an unguarded method. The check lives in the
 * interceptor the composition root creates, so only a call through `buildServer` proves
 * that the root really wires it in.
 *
 * @module tests/unit/buildServer
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clearExtension, getOption, hasOption, setExtension } from "@bufbuild/protobuf";
import { method_acl } from "#gen/acl/v1/options_pb.ts";
import { TaskService } from "#gen/taskboard/v1/task_service_pb.ts";
import { createDb } from "../../src/db/client.ts";
import { buildServer } from "../../src/server.ts";
import { createSpiceDb, createSpiceDbTransport } from "../../src/spicedb/client.ts";

/** Options with real, lazily connecting clients that point at nothing. */
function offlineOptions() {
    return {
        db: createDb("postgres://nobody:nothing@127.0.0.1:1/none"),
        spicedb: createSpiceDb(createSpiceDbTransport({ endpoint: "http://127.0.0.1:1", presharedKey: "unit-test" })),
        jwksUri: "http://127.0.0.1:1/keys",
        issuer: "http://127.0.0.1:1",
        audience: "unit-test",
        port: 0,
    };
}

describe("buildServer", () => {
    it("builds for the shipped contracts without any service running", () => {
        const server = buildServer(offlineOptions());
        assert.equal(server.state, "created");
    });

    it("refuses to build when a business method has no access declaration, and names the method", () => {
        // The shipped descriptor is changed in place and restored: the composition root
        // reads the real service descriptors, and this test process runs nothing else.
        const getTask = TaskService.method.getTask;
        const options = getTask.proto.options;
        assert.ok(options && hasOption(getTask, method_acl), "the shipped GetTask declares an access rule");
        const declared = getOption(getTask, method_acl);
        clearExtension(options, method_acl);
        try {
            assert.throws(() => buildServer(offlineOptions()), /taskboard\.v1\.TaskService\/GetTask/);
        } finally {
            setExtension(options, method_acl, declared);
        }
        assert.equal(buildServer(offlineOptions()).state, "created", "the descriptor is restored");
    });
});
