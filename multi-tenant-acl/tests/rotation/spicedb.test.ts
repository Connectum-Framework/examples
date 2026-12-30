import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { constants, type Http2Session } from "node:http2";
import { it } from "node:test";
import { Code } from "@connectrpc/connect";
import { Http2SessionManager } from "@connectrpc/connect-node";
import { createSpiceDb, createSpiceDbTransport, spiceDbConfigFromEnv, userSubject } from "../../src/spicedb/client.ts";
import { Permission, Relation, SchemaType } from "../../src/spicedb/names.ts";

it("keeps serving reads and single writes across graceful SpiceDB rotations", { timeout: 30_000 }, async (t) => {
    const config = spiceDbConfigFromEnv();
    assert.match(config.endpoint, /^http:\/\/[a-z0-9_-]+-spicedb-rotation-run-[a-z0-9]+:50051$/);
    const sessions = new Set<Http2Session>();
    const paths: string[] = [];
    const rotations: Promise<number>[] = [];
    t.after(() => {
        for (const session of sessions) session.destroy();
    });

    // Observe the actual HTTP/2 streams. Counting stored tuples cannot detect a
    // replayed TOUCH because that operation is idempotent.
    const request = Http2SessionManager.prototype.request;
    t.mock.method(
        Http2SessionManager.prototype,
        "request",
        async function (this: Http2SessionManager, ...args: Parameters<typeof request>) {
            const stream = await request.apply(this, args);
            const session = stream.session;
            assert.ok(session);
            sessions.add(session);
            paths.push(args[1]);
            const rotation = Promise.withResolvers<number>();
            session.once("goaway", rotation.resolve);
            rotations.push(rotation.promise);
            return stream;
        },
    );

    // Wait for the server's event, including its timing jitter. Each operation
    // must use exactly one stream and a session distinct from all earlier ones.
    let calls = 0;
    async function rotated(method: string) {
        calls++;
        assert.equal(paths.length, calls);
        assert.equal(paths[calls - 1], `/authzed.api.v1.PermissionsService/${method}`);
        assert.equal(sessions.size, calls);
        assert.equal(await rotations[calls - 1], constants.NGHTTP2_NO_ERROR);
    }

    const client = createSpiceDb(createSpiceDbTransport(config));
    const resource = { type: SchemaType.organization, id: randomUUID() };
    const subject = userSubject(randomUUID());
    const owner = { resource, relation: Relation.owner, subject };
    const check = { resource, permission: Permission.isAdmin, subject };
    const filter = { resourceType: resource.type, resourceId: resource.id };

    await client.writeRelationships([{ ...owner, operation: "touch" }]);
    await rotated("WriteRelationships");
    assert.equal(await client.check(check), true);
    await rotated("CheckPermission");
    await assert.rejects(
        client.writeRelationships([{ ...owner, subject: userSubject("invalid id"), operation: "touch" }]),
        { code: Code.InvalidArgument },
    );
    await rotated("WriteRelationships");
    assert.deepEqual(await client.readRelationships(filter), [owner]);
    await rotated("ReadRelationships");
    await client.deleteRelationships(filter);
    await rotated("DeleteRelationships");
    assert.equal(await client.check(check), false);
    await rotated("CheckPermission");
    t.diagnostic(`Observed ${sessions.size} sessions and ${calls} graceful rotations`);
});
