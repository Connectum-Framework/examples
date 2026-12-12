/**
 * Thin SpiceDB client over the generated `authzed.api.v1.PermissionsService`.
 *
 * Every read asks for `fully_consistent`: a revoke or a member removal has to be
 * visible to the very next request, and one ZedToken cannot promise that when a
 * grant on an ancestor changes what its descendants answer. The cost is a read
 * at the newest revision on every call.
 *
 * The helpers return plain values, not protobuf messages, so callers and tests
 * do not need to know the wire shapes.
 *
 * @module spicedb/client
 */

import { create } from "@bufbuild/protobuf";
import type { Interceptor, Transport } from "@connectrpc/connect";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import type { ObjectReference, SubjectReference } from "#gen/vendor/authzed/api/v1/core_pb.ts";
import {
    ObjectReferenceSchema,
    RelationshipSchema,
    RelationshipUpdate_Operation,
    RelationshipUpdateSchema,
    SubjectReferenceSchema,
} from "#gen/vendor/authzed/api/v1/core_pb.ts";
import type { RelationshipFilter } from "#gen/vendor/authzed/api/v1/permission_service_pb.ts";
import {
    CheckBulkPermissionsRequestItemSchema,
    CheckBulkPermissionsRequestSchema,
    CheckPermissionRequestSchema,
    CheckPermissionResponse_Permissionship,
    ConsistencySchema,
    DeleteRelationshipsRequestSchema,
    LookupPermissionship,
    LookupResourcesRequestSchema,
    PermissionsService,
    ReadRelationshipsRequestSchema,
    RelationshipFilterSchema,
    SubjectFilterSchema,
    WriteRelationshipsRequestSchema,
} from "#gen/vendor/authzed/api/v1/permission_service_pb.ts";
import { SchemaType } from "./names.ts";

/** Connection settings, read from the environment. */
export interface SpiceDbConfig {
    /** Base URL of the SpiceDB gRPC endpoint, for example `http://spicedb:50051`. */
    readonly endpoint: string;
    /** Preshared key the SpiceDB server was started with. */
    readonly presharedKey: string;
}

/** A SpiceDB object: a schema type and an id. */
export interface ObjectRef {
    readonly type: string;
    readonly id: string;
}

/** The party a permission is asked for or a relationship points at. */
export interface SubjectRef extends ObjectRef {
    /** Set for `team#member`: the subject is the set of the team's members. */
    readonly relation?: string;
}

/** One permission question. */
export interface CheckItem {
    readonly resource: ObjectRef;
    readonly permission: string;
    readonly subject: SubjectRef;
}

/** One stored relationship: `resource#relation@subject`. */
export interface StoredRelationship {
    readonly resource: ObjectRef;
    readonly relation: string;
    readonly subject: SubjectRef;
}

/** One change of a write: create-or-update (`touch`) or remove (`delete`). */
export interface RelationshipChange extends StoredRelationship {
    readonly operation: "touch" | "delete";
}

/** Which stored relationships a read or delete matches. Only the type is required. */
export interface RelationshipQuery {
    readonly resourceType: string;
    readonly resourceId?: string;
    readonly relation?: string;
    readonly subjectType?: string;
    readonly subjectId?: string;
}

/** The operations the service needs from SpiceDB. */
export interface SpiceDb {
    /** True when the subject has the permission. A conditional answer counts as no: the schema has no caveats. */
    check(item: CheckItem): Promise<boolean>;
    /** One answer per item, in the order of `items`; a list over SpiceDB's per-request limit is split and read at one revision. */
    checkBulk(items: readonly CheckItem[]): Promise<boolean[]>;
    /** Ids of every resource of `resourceType` on which the subject has `permission`. */
    lookupResources(query: { resourceType: string; permission: string; subject: SubjectRef }): Promise<string[]>;
    readRelationships(query: RelationshipQuery): Promise<StoredRelationship[]>;
    writeRelationships(changes: readonly RelationshipChange[]): Promise<void>;
    /** Removes every relationship the query matches; matching none is not an error. */
    deleteRelationships(query: RelationshipQuery): Promise<void>;
}

/** The subject of a user, named by the identity provider's `sub`. */
export function userSubject(sub: string): SubjectRef {
    return { type: SchemaType.user, id: sub };
}

/**
 * Reads the connection settings.
 *
 * @throws Error naming the missing variable.
 */
export function spiceDbConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SpiceDbConfig {
    const endpoint = env.SPICEDB_ENDPOINT;
    const presharedKey = env.SPICEDB_PRESHARED_KEY;
    if (endpoint === undefined || endpoint === "") {
        throw new Error("SPICEDB_ENDPOINT is not set");
    }
    if (presharedKey === undefined || presharedKey === "") {
        throw new Error("SPICEDB_PRESHARED_KEY is not set");
    }
    return { endpoint, presharedKey };
}

/** Outgoing interceptor that authenticates every call with the preshared key. */
export function presharedKeyInterceptor(presharedKey: string): Interceptor {
    return (next) => (req) => {
        req.header.set("authorization", `Bearer ${presharedKey}`);
        return next(req);
    };
}

/** gRPC transport to SpiceDB that sends the preshared key on every call. */
export function createSpiceDbTransport(config: SpiceDbConfig): Transport {
    return createGrpcTransport({
        baseUrl: config.endpoint,
        interceptors: [presharedKeyInterceptor(config.presharedKey)],
    });
}

/**
 * `CheckBulkPermissions` refuses a request of more than 10 000 items as a whole
 * (`maxBulkCheckCount` in `internal/services/v1/bulkcheck.go` of SpiceDB v1.57.1), so a
 * longer list is sent in pieces of this size.
 */
const MAX_BULK_CHECK_ITEMS = 10_000;

/** Newest revision: a write that returned is visible to this read. */
function fullyConsistent() {
    return create(ConsistencySchema, { requirement: { case: "fullyConsistent", value: true } });
}

function objectReference(ref: ObjectRef): ObjectReference {
    return create(ObjectReferenceSchema, { objectType: ref.type, objectId: ref.id });
}

function subjectReference(subject: SubjectRef): SubjectReference {
    return create(SubjectReferenceSchema, {
        object: objectReference(subject),
        optionalRelation: subject.relation ?? "",
    });
}

function relationshipFilter(query: RelationshipQuery): RelationshipFilter {
    return create(RelationshipFilterSchema, {
        resourceType: query.resourceType,
        optionalResourceId: query.resourceId ?? "",
        optionalRelation: query.relation ?? "",
        optionalSubjectFilter:
            query.subjectType === undefined
                ? undefined
                : create(SubjectFilterSchema, {
                      subjectType: query.subjectType,
                      optionalSubjectId: query.subjectId ?? "",
                  }),
    });
}

/**
 * Builds the SpiceDB operations over a transport.
 *
 * @param transport gRPC transport (`createSpiceDbTransport`), or a router
 *        transport that stands in for SpiceDB in tests.
 * @param options.timeoutMs deadline of every call; a SpiceDB that does not
 *        answer in time fails the call with `DEADLINE_EXCEEDED`.
 */
export function createSpiceDb(transport: Transport, options: { timeoutMs?: number } = {}): SpiceDb {
    const client = createClient(PermissionsService, transport);
    const callOptions = { timeoutMs: options.timeoutMs ?? 5_000 };

    return {
        async check(item) {
            const response = await client.checkPermission(
                create(CheckPermissionRequestSchema, {
                    consistency: fullyConsistent(),
                    resource: objectReference(item.resource),
                    permission: item.permission,
                    subject: subjectReference(item.subject),
                }),
                callOptions,
            );
            return response.permissionship === CheckPermissionResponse_Permissionship.HAS_PERMISSION;
        },

        async checkBulk(items) {
            const answers: boolean[] = [];
            // The first request reads the newest revision; every later one is pinned to the
            // revision that answered it, so the pieces of one list are one snapshot.
            let consistency = fullyConsistent();
            for (let start = 0; start < items.length; start += MAX_BULK_CHECK_ITEMS) {
                const batch = items.slice(start, start + MAX_BULK_CHECK_ITEMS);
                const response = await client.checkBulkPermissions(
                    create(CheckBulkPermissionsRequestSchema, {
                        consistency,
                        items: batch.map((item) =>
                            create(CheckBulkPermissionsRequestItemSchema, {
                                resource: objectReference(item.resource),
                                permission: item.permission,
                                subject: subjectReference(item.subject),
                            }),
                        ),
                    }),
                    callOptions,
                );
                if (response.pairs.length !== batch.length) {
                    throw new ConnectError(
                        `SpiceDB answered ${response.pairs.length} of ${batch.length} bulk checks`,
                        Code.Internal,
                    );
                }
                for (const pair of response.pairs) {
                    if (pair.response.case === "error") {
                        throw new ConnectError(
                            `SpiceDB bulk check failed: ${pair.response.value.message}`,
                            Code.Internal,
                        );
                    }
                    answers.push(
                        pair.response.case === "item" &&
                            pair.response.value.permissionship ===
                                CheckPermissionResponse_Permissionship.HAS_PERMISSION,
                    );
                }
                if (response.checkedAt !== undefined) {
                    consistency = create(ConsistencySchema, {
                        requirement: { case: "atExactSnapshot", value: response.checkedAt },
                    });
                }
            }
            return answers;
        },

        async lookupResources(query) {
            const ids: string[] = [];
            const stream = client.lookupResources(
                create(LookupResourcesRequestSchema, {
                    consistency: fullyConsistent(),
                    resourceObjectType: query.resourceType,
                    permission: query.permission,
                    subject: subjectReference(query.subject),
                }),
                callOptions,
            );
            for await (const item of stream) {
                // Only a definite yes is a hit; the schema declares no caveats, so a
                // conditional answer cannot occur and must not widen access if it does.
                if (item.permissionship === LookupPermissionship.HAS_PERMISSION) {
                    ids.push(item.resourceObjectId);
                }
            }
            return ids;
        },

        async readRelationships(query) {
            const found: StoredRelationship[] = [];
            const stream = client.readRelationships(
                create(ReadRelationshipsRequestSchema, {
                    consistency: fullyConsistent(),
                    relationshipFilter: relationshipFilter(query),
                }),
                callOptions,
            );
            for await (const item of stream) {
                const rel = item.relationship;
                if (rel?.resource === undefined || rel.subject?.object === undefined) {
                    continue;
                }
                found.push({
                    resource: { type: rel.resource.objectType, id: rel.resource.objectId },
                    relation: rel.relation,
                    subject: {
                        type: rel.subject.object.objectType,
                        id: rel.subject.object.objectId,
                        ...(rel.subject.optionalRelation === "" ? {} : { relation: rel.subject.optionalRelation }),
                    },
                });
            }
            return found;
        },

        async writeRelationships(changes) {
            if (changes.length === 0) {
                return;
            }
            await client.writeRelationships(
                create(WriteRelationshipsRequestSchema, {
                    updates: changes.map((change) =>
                        create(RelationshipUpdateSchema, {
                            operation:
                                change.operation === "touch"
                                    ? RelationshipUpdate_Operation.TOUCH
                                    : RelationshipUpdate_Operation.DELETE,
                            relationship: create(RelationshipSchema, {
                                resource: objectReference(change.resource),
                                relation: change.relation,
                                subject: subjectReference(change.subject),
                            }),
                        }),
                    ),
                }),
                callOptions,
            );
        },

        async deleteRelationships(query) {
            await client.deleteRelationships(
                create(DeleteRelationshipsRequestSchema, { relationshipFilter: relationshipFilter(query) }),
                callOptions,
            );
        },
    };
}
