/**
 * The SpiceDB helpers put the right message on the wire and turn the answers
 * into plain values: every read asks for the newest revision, a conditional
 * answer never counts as access, and the preshared key rides on every call.
 *
 * @module tests/unit/spicedbClient
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Interceptor } from "@connectrpc/connect";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { RelationshipUpdate_Operation } from "#gen/vendor/authzed/api/v1/core_pb.ts";
import type {
    CheckBulkPermissionsRequest,
    CheckPermissionRequest,
    DeleteRelationshipsRequest,
    LookupResourcesRequest,
    ReadRelationshipsRequest,
    WriteRelationshipsRequest,
} from "#gen/vendor/authzed/api/v1/permission_service_pb.ts";
import {
    CheckPermissionResponse_Permissionship,
    LookupPermissionship,
    PermissionsService,
} from "#gen/vendor/authzed/api/v1/permission_service_pb.ts";
import { createSpiceDb, presharedKeyInterceptor, spiceDbConfigFromEnv, userSubject } from "../../src/spicedb/client.ts";

const HAS = CheckPermissionResponse_Permissionship.HAS_PERMISSION;
const NO = CheckPermissionResponse_Permissionship.NO_PERMISSION;
const CONDITIONAL = CheckPermissionResponse_Permissionship.CONDITIONAL_PERMISSION;

const subject = userSubject("alice");

function isFullyConsistent(request: { consistency?: { requirement: { case: string | undefined } } }): boolean {
    return request.consistency?.requirement.case === "fullyConsistent";
}

describe("SpiceDB client", () => {
    it("asks check at the newest revision and treats only HAS_PERMISSION as a yes", async () => {
        const seen: CheckPermissionRequest[] = [];
        const answers = [HAS, NO, CONDITIONAL];
        const spicedb = createSpiceDb(
            createRouterTransport(({ service }) => {
                service(PermissionsService, {
                    checkPermission(request) {
                        seen.push(request);
                        return { permissionship: answers[seen.length - 1] ?? NO };
                    },
                });
            }),
        );
        const item = { resource: { type: "task", id: "t1" }, permission: "view", subject };
        assert.deepEqual(
            [await spicedb.check(item), await spicedb.check(item), await spicedb.check(item)],
            [true, false, false],
        );
        assert.ok(seen.every(isFullyConsistent));
        assert.equal(seen[0]?.resource?.objectType, "task");
        assert.equal(seen[0]?.subject?.object?.objectId, "alice");
    });

    it("returns one bulk answer per item in order, newest revision, and makes no call for an empty list", async () => {
        const seen: CheckBulkPermissionsRequest[] = [];
        const spicedb = createSpiceDb(
            createRouterTransport(({ service }) => {
                service(PermissionsService, {
                    checkBulkPermissions(request) {
                        seen.push(request);
                        return {
                            pairs: request.items.map((item) => ({
                                request: item,
                                response: {
                                    case: "item" as const,
                                    value: { permissionship: item.resource?.objectId === "t2" ? NO : HAS },
                                },
                            })),
                        };
                    },
                });
            }),
        );
        const items = ["t1", "t2", "t3"].map((id) => ({ resource: { type: "task", id }, permission: "view", subject }));
        assert.deepEqual(await spicedb.checkBulk(items), [true, false, true]);
        assert.deepEqual(await spicedb.checkBulk([]), []);
        assert.equal(seen.length, 1);
        assert.ok(isFullyConsistent(seen[0] as CheckBulkPermissionsRequest));
    });

    describe("a bulk list longer than SpiceDB accepts in one request", () => {
        const LIMIT = 10_000;

        /** A SpiceDB that refuses a request over the limit, as v1.57.1 does, and denies every id divisible by 7. */
        function limitedSpiceDb(seen: CheckBulkPermissionsRequest[], failOnCall?: number) {
            return createSpiceDb(
                createRouterTransport(({ service }) => {
                    service(PermissionsService, {
                        checkBulkPermissions(request) {
                            seen.push(request);
                            if (request.items.length > LIMIT) {
                                throw new ConnectError("too many checks", Code.InvalidArgument);
                            }
                            return {
                                checkedAt: { token: `revision-${seen.length}` },
                                pairs: request.items.map((item) => ({
                                    request: item,
                                    response:
                                        seen.length === failOnCall
                                            ? {
                                                  case: "error" as const,
                                                  value: { code: 13, message: "datastore down" },
                                              }
                                            : {
                                                  case: "item" as const,
                                                  value: {
                                                      permissionship:
                                                          Number(item.resource?.objectId) % 7 === 0 ? NO : HAS,
                                                  },
                                              },
                                })),
                            };
                        },
                    });
                }),
            );
        }

        const itemsOf = (count: number) =>
            Array.from({ length: count }, (_, id) => ({
                resource: { type: "task", id: String(id) },
                permission: "view",
                subject,
            }));

        it("splits the list into requests of at most 10 000 and merges the answers in input order", async () => {
            const seen: CheckBulkPermissionsRequest[] = [];
            const count = 2 * LIMIT + 5;
            const answers = await limitedSpiceDb(seen).checkBulk(itemsOf(count));
            assert.deepEqual(
                seen.map((request) => request.items.length),
                [LIMIT, LIMIT, 5],
            );
            assert.equal(answers.length, count);
            // The ids cross the batch borders (9999 | 10000, 19999 | 20000), so a merge in the
            // wrong order or a repeated batch would flip some of these.
            assert.deepEqual(
                answers,
                Array.from({ length: count }, (_, id) => id % 7 !== 0),
            );
        });

        it("reads every piece at the revision the first one answered from", async () => {
            const seen: CheckBulkPermissionsRequest[] = [];
            await limitedSpiceDb(seen).checkBulk(itemsOf(LIMIT + 1));
            assert.ok(isFullyConsistent(seen[0] as CheckBulkPermissionsRequest));
            const second = seen[1]?.consistency?.requirement;
            assert.equal(second?.case, "atExactSnapshot");
            assert.equal(second?.case === "atExactSnapshot" ? second.value.token : undefined, "revision-1");
        });

        it("sends exactly 10 000 items in one request", async () => {
            const seen: CheckBulkPermissionsRequest[] = [];
            await limitedSpiceDb(seen).checkBulk(itemsOf(LIMIT));
            assert.equal(seen.length, 1);
        });

        it("fails the whole call with INTERNAL when a later piece reports an error, not a denial", async () => {
            const seen: CheckBulkPermissionsRequest[] = [];
            await assert.rejects(
                limitedSpiceDb(seen, 2).checkBulk(itemsOf(LIMIT + 1)),
                (error: unknown) =>
                    error instanceof ConnectError &&
                    error.code === Code.Internal &&
                    error.message.includes("datastore down"),
            );
        });
    });

    it("collects the streamed lookup into ids and drops conditional hits", async () => {
        const seen: LookupResourcesRequest[] = [];
        const spicedb = createSpiceDb(
            createRouterTransport(({ service }) => {
                service(PermissionsService, {
                    async *lookupResources(request) {
                        seen.push(request);
                        yield { resourceObjectId: "p1", permissionship: LookupPermissionship.HAS_PERMISSION };
                        yield { resourceObjectId: "p2", permissionship: LookupPermissionship.CONDITIONAL_PERMISSION };
                        yield { resourceObjectId: "p3", permissionship: LookupPermissionship.HAS_PERMISSION };
                    },
                });
            }),
        );
        const ids = await spicedb.lookupResources({ resourceType: "project", permission: "view", subject });
        assert.deepEqual(ids, ["p1", "p3"]);
        assert.ok(isFullyConsistent(seen[0] as LookupResourcesRequest));
        assert.equal(seen[0]?.resourceObjectType, "project");
    });

    it("reads relationships by filter into plain values, with the team#member subject relation kept", async () => {
        const seen: ReadRelationshipsRequest[] = [];
        const spicedb = createSpiceDb(
            createRouterTransport(({ service }) => {
                service(PermissionsService, {
                    async *readRelationships(request) {
                        seen.push(request);
                        yield {
                            relationship: {
                                resource: { objectType: "task", objectId: "t1" },
                                relation: "viewer",
                                subject: {
                                    object: { objectType: "team", objectId: "tm1" },
                                    optionalRelation: "member",
                                },
                            },
                        };
                        yield {
                            relationship: {
                                resource: { objectType: "task", objectId: "t1" },
                                relation: "editor",
                                subject: { object: { objectType: "user", objectId: "bob" }, optionalRelation: "" },
                            },
                        };
                    },
                });
            }),
        );
        const found = await spicedb.readRelationships({ resourceType: "task", resourceId: "t1", subjectType: "user" });
        assert.deepEqual(found, [
            {
                resource: { type: "task", id: "t1" },
                relation: "viewer",
                subject: { type: "team", id: "tm1", relation: "member" },
            },
            { resource: { type: "task", id: "t1" }, relation: "editor", subject: { type: "user", id: "bob" } },
        ]);
        assert.ok(isFullyConsistent(seen[0] as ReadRelationshipsRequest));
        assert.equal(seen[0]?.relationshipFilter?.optionalResourceId, "t1");
        assert.equal(seen[0]?.relationshipFilter?.optionalSubjectFilter?.subjectType, "user");
    });

    it("writes touch as TOUCH and delete as DELETE in one request, and writes nothing for an empty list", async () => {
        const seen: WriteRelationshipsRequest[] = [];
        const spicedb = createSpiceDb(
            createRouterTransport(({ service }) => {
                service(PermissionsService, {
                    writeRelationships(request) {
                        seen.push(request);
                        return {};
                    },
                });
            }),
        );
        await spicedb.writeRelationships([
            {
                operation: "touch",
                resource: { type: "task", id: "t1" },
                relation: "parent",
                subject: { type: "project", id: "p1" },
            },
            {
                operation: "delete",
                resource: { type: "task", id: "t1" },
                relation: "viewer",
                subject: { type: "team", id: "tm1", relation: "member" },
            },
        ]);
        await spicedb.writeRelationships([]);
        assert.equal(seen.length, 1);
        const [touch, remove] = seen[0]?.updates ?? [];
        assert.equal(touch?.operation, RelationshipUpdate_Operation.TOUCH);
        assert.equal(remove?.operation, RelationshipUpdate_Operation.DELETE);
        assert.equal(remove?.relationship?.subject?.optionalRelation, "member");
    });

    it("deletes by filter", async () => {
        const seen: DeleteRelationshipsRequest[] = [];
        const spicedb = createSpiceDb(
            createRouterTransport(({ service }) => {
                service(PermissionsService, {
                    deleteRelationships(request) {
                        seen.push(request);
                        return {};
                    },
                });
            }),
        );
        await spicedb.deleteRelationships({ resourceType: "task", resourceId: "t1" });
        assert.equal(seen[0]?.relationshipFilter?.resourceType, "task");
        assert.equal(seen[0]?.relationshipFilter?.optionalResourceId, "t1");
        assert.equal(seen[0]?.relationshipFilter?.optionalSubjectFilter, undefined);
    });

    it("sends the preshared key as a bearer token on every outgoing call", async () => {
        const headers = new Headers();
        const next: Parameters<Interceptor>[0] = async (req) => req as never;
        await presharedKeyInterceptor("secret-key")(next)({ header: headers } as never);
        assert.equal(headers.get("authorization"), "Bearer secret-key");
    });

    describe("configuration", () => {
        it("reads endpoint and key from the environment", () => {
            assert.deepEqual(
                spiceDbConfigFromEnv({ SPICEDB_ENDPOINT: "http://spicedb:50051", SPICEDB_PRESHARED_KEY: "k" }),
                {
                    endpoint: "http://spicedb:50051",
                    presharedKey: "k",
                },
            );
        });

        it("names the missing variable", () => {
            assert.throws(() => spiceDbConfigFromEnv({ SPICEDB_PRESHARED_KEY: "k" }), /SPICEDB_ENDPOINT/);
            assert.throws(() => spiceDbConfigFromEnv({ SPICEDB_ENDPOINT: "http://x" }), /SPICEDB_PRESHARED_KEY/);
            assert.throws(
                () => spiceDbConfigFromEnv({ SPICEDB_ENDPOINT: "http://x", SPICEDB_PRESHARED_KEY: "" }),
                /SPICEDB_PRESHARED_KEY/,
            );
        });
    });
});
