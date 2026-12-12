/**
 * The owner rules of OrganizationService, driven through a real in-memory RPC
 * against an in-memory relationship store: the creator is the owner, the owner
 * cannot be removed or demoted by anyone, the owner role cannot be handed out,
 * and the member list reports the highest standing of each user.
 *
 * The store applies writes and answers reads, so a test fails when the handler
 * writes the wrong relation or forgets to look before it writes, not only when
 * the status code is wrong.
 *
 * @module tests/unit/organizationService
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { createMockAuthContext, withAuthContext } from "@connectum/auth/testing";
import { ObjectType } from "#gen/taskboard/v1/common_pb.ts";
import { OrganizationRole, OrganizationService } from "#gen/taskboard/v1/organization_service_pb.ts";
import type { Db } from "../../src/db/client.ts";
import { createOrganizationService } from "../../src/services/organizationService.ts";
import type { RelationshipChange, RelationshipQuery, SpiceDb, StoredRelationship } from "../../src/spicedb/client.ts";

const ORG = "11111111-1111-4111-8111-111111111111";

/** One line per stored relationship, so a test can compare the whole store at once. */
function line(rel: StoredRelationship): string {
    return `${rel.resource.type}:${rel.resource.id}#${rel.relation}@${rel.subject.type}:${rel.subject.id}`;
}

/** A SpiceDb that keeps relationships in memory; the operations the organization service does not use throw. */
function memorySpiceDb(initial: readonly StoredRelationship[] = []) {
    const stored = new Map<string, StoredRelationship>(initial.map((rel) => [line(rel), rel]));
    const unused = async (): Promise<never> => {
        throw new Error("the organization service must not call this operation");
    };
    const matches = (rel: StoredRelationship, query: RelationshipQuery) =>
        rel.resource.type === query.resourceType &&
        (query.resourceId === undefined || rel.resource.id === query.resourceId) &&
        (query.relation === undefined || rel.relation === query.relation) &&
        (query.subjectType === undefined || rel.subject.type === query.subjectType) &&
        (query.subjectId === undefined || rel.subject.id === query.subjectId);
    const spicedb: SpiceDb = {
        check: unused,
        checkBulk: unused,
        lookupResources: unused,
        async readRelationships(query) {
            return [...stored.values()].filter((rel) => matches(rel, query));
        },
        async writeRelationships(changes: readonly RelationshipChange[]) {
            for (const change of changes) {
                const rel: StoredRelationship = {
                    resource: change.resource,
                    relation: change.relation,
                    subject: change.subject,
                };
                if (change.operation === "touch") {
                    stored.set(line(rel), rel);
                } else {
                    stored.delete(line(rel));
                }
            }
        },
        deleteRelationships: unused,
    };
    return { spicedb, snapshot: () => [...stored.keys()].sort() };
}

/** The relationships of an organization with an owner, an admin and a member. */
function seeded(): StoredRelationship[] {
    const org = { type: "organization", id: ORG };
    return [
        { resource: org, relation: "owner", subject: { type: "user", id: "alice" } },
        { resource: org, relation: "admin", subject: { type: "user", id: "bob" } },
        { resource: org, relation: "member", subject: { type: "user", id: "carol" } },
    ];
}

/** An OrganizationService client wired to the handlers; `caller` is the authenticated subject. */
function clientFor(spicedb: SpiceDb, caller = "bob") {
    const definition = createOrganizationService({ db: {} as Db, spicedb });
    const transport = createRouterTransport((router) => {
        definition.register(router, { wrapHandlers: (_descriptor, handlers) => handlers as never });
    });
    const client = createClient(OrganizationService, transport);
    const organization = { type: ObjectType.ORGANIZATION, id: ORG };
    // The handlers read the caller from the auth context the JWT interceptor would set.
    const as = <T>(call: () => Promise<T>) => withAuthContext(createMockAuthContext({ subject: caller }), call);
    return { client, organization, as };
}

async function codeOf(call: Promise<unknown>): Promise<Code | undefined> {
    try {
        await call;
        return undefined;
    } catch (error) {
        return ConnectError.from(error).code;
    }
}

describe("OrganizationService owner rules", () => {
    it("lists the owner with the owner role, the admin and the member with theirs", async () => {
        const { spicedb } = memorySpiceDb(seeded());
        const { client, organization, as } = clientFor(spicedb);
        const { members } = await as(() => client.listMembers({ organization }));
        assert.deepEqual(
            members.map((member) => [member.userId, member.role]),
            [
                ["alice", OrganizationRole.OWNER],
                ["bob", OrganizationRole.ADMIN],
                ["carol", OrganizationRole.MEMBER],
            ],
        );
    });

    it("reports the highest standing of a user stored with several relations", async () => {
        const org = { type: "organization", id: ORG };
        const { spicedb } = memorySpiceDb([
            { resource: org, relation: "member", subject: { type: "user", id: "alice" } },
            { resource: org, relation: "admin", subject: { type: "user", id: "alice" } },
            { resource: org, relation: "owner", subject: { type: "user", id: "alice" } },
        ]);
        const { client, organization, as } = clientFor(spicedb);
        const { members } = await as(() => client.listMembers({ organization }));
        assert.deepEqual(
            members.map((member) => [member.userId, member.role]),
            [["alice", OrganizationRole.OWNER]],
        );
    });

    it("answers FAILED_PRECONDITION when an admin removes the owner, and the owner stays", async () => {
        const { spicedb, snapshot } = memorySpiceDb(seeded());
        const before = snapshot();
        const { client, organization, as } = clientFor(spicedb, "bob");
        const code = await codeOf(as(() => client.removeMember({ organization, userId: "alice" })));
        assert.equal(code, Code.FailedPrecondition);
        assert.deepEqual(snapshot(), before);
    });

    it("answers FAILED_PRECONDITION when the owner removes themself", async () => {
        const { spicedb, snapshot } = memorySpiceDb(seeded());
        const before = snapshot();
        const { client, organization, as } = clientFor(spicedb, "alice");
        const code = await codeOf(as(() => client.removeMember({ organization, userId: "alice" })));
        assert.equal(code, Code.FailedPrecondition);
        assert.deepEqual(snapshot(), before);
    });

    for (const [name, role] of [
        ["MEMBER", OrganizationRole.MEMBER],
        ["ADMIN", OrganizationRole.ADMIN],
    ] as const) {
        it(`answers FAILED_PRECONDITION when a role change to ${name} is aimed at the owner`, async () => {
            const { spicedb, snapshot } = memorySpiceDb(seeded());
            const before = snapshot();
            const { client, organization, as } = clientFor(spicedb, "bob");
            const code = await codeOf(as(() => client.addMember({ organization, userId: "alice", role })));
            assert.equal(code, Code.FailedPrecondition);
            assert.deepEqual(snapshot(), before);
        });
    }

    it("answers INVALID_ARGUMENT when a member is added with the owner role, and writes nothing", async () => {
        const { spicedb, snapshot } = memorySpiceDb(seeded());
        const before = snapshot();
        const { client, organization, as } = clientFor(spicedb, "bob");
        const code = await codeOf(
            as(() => client.addMember({ organization, userId: "dave", role: OrganizationRole.OWNER })),
        );
        assert.equal(code, Code.InvalidArgument);
        assert.deepEqual(snapshot(), before);
    });

    it("answers INVALID_ARGUMENT for the owner role even when it is aimed at the owner", async () => {
        const { spicedb } = memorySpiceDb(seeded());
        const { client, organization, as } = clientFor(spicedb, "bob");
        const code = await codeOf(
            as(() => client.addMember({ organization, userId: "alice", role: OrganizationRole.OWNER })),
        );
        assert.equal(code, Code.InvalidArgument);
    });

    it("still adds, promotes and removes an ordinary member", async () => {
        const { spicedb, snapshot } = memorySpiceDb(seeded());
        const { client, organization, as } = clientFor(spicedb, "alice");
        await as(() => client.addMember({ organization, userId: "dave", role: OrganizationRole.MEMBER }));
        await as(() => client.addMember({ organization, userId: "dave", role: OrganizationRole.ADMIN }));
        assert.ok(snapshot().includes(`organization:${ORG}#admin@user:dave`));
        assert.ok(!snapshot().includes(`organization:${ORG}#member@user:dave`));
        await as(() => client.removeMember({ organization, userId: "dave" }));
        assert.ok(!snapshot().some((entry) => entry.endsWith("@user:dave")));
    });
});
