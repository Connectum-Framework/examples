/**
 * A SpiceDB failure must reach an API caller as UNAVAILABLE or INTERNAL. Passed
 * through unchanged, a SpiceDB PERMISSION_DENIED (wrong preshared key) would look
 * like the caller's own missing permission.
 *
 * @module tests/unit/guardSpiceDb
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Code, ConnectError } from "@connectrpc/connect";
import type { SpiceDb } from "../../src/spicedb/client.ts";
import { guardSpiceDb } from "../../src/spicedb/errors.ts";

function failing(code: Code): SpiceDb {
    const fail = async (): Promise<never> => {
        throw new ConnectError("backend says no", code);
    };
    return {
        check: fail,
        checkBulk: fail,
        lookupResources: fail,
        readRelationships: fail,
        writeRelationships: fail,
        deleteRelationships: fail,
    };
}

async function codeOf(call: Promise<unknown>): Promise<Code | undefined> {
    try {
        await call;
        return undefined;
    } catch (error) {
        return ConnectError.from(error).code;
    }
}

describe("guardSpiceDb", () => {
    it("tells UNAVAILABLE for an unreachable backend on every operation", async () => {
        const guarded = guardSpiceDb(failing(Code.Unavailable));
        const item = { resource: { type: "task", id: "t" }, permission: "view", subject: { type: "user", id: "u" } };
        assert.equal(await codeOf(guarded.check(item)), Code.Unavailable);
        assert.equal(await codeOf(guarded.checkBulk([item])), Code.Unavailable);
        assert.equal(
            await codeOf(guarded.lookupResources({ resourceType: "task", permission: "view", subject: item.subject })),
            Code.Unavailable,
        );
        assert.equal(await codeOf(guarded.readRelationships({ resourceType: "task" })), Code.Unavailable);
        assert.equal(await codeOf(guarded.writeRelationships([])), Code.Unavailable);
        assert.equal(await codeOf(guarded.deleteRelationships({ resourceType: "task" })), Code.Unavailable);
    });

    it("hides a backend PERMISSION_DENIED behind INTERNAL instead of passing it as the caller's own", async () => {
        const guarded = guardSpiceDb(failing(Code.PermissionDenied));
        assert.equal(await codeOf(guarded.readRelationships({ resourceType: "task" })), Code.Internal);
    });

    it("returns the backend's answer unchanged on success", async () => {
        const inner: SpiceDb = { ...failing(Code.Internal), check: async () => true };
        const guarded = guardSpiceDb(inner);
        assert.equal(
            await guarded.check({
                resource: { type: "task", id: "t" },
                permission: "view",
                subject: { type: "user", id: "u" },
            }),
            true,
        );
    });
});
