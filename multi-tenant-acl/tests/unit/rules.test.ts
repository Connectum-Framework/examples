/**
 * The rules that sit beside the declared permission: who may receive a grant,
 * who may hand out a subtree, who may be assigned a task. Each is run against a
 * SpiceDB stand-in that records what it was asked, so a test fails when the rule
 * asks about the wrong object, the wrong subject or the wrong permission, not
 * only when the verdict is wrong.
 *
 * @module tests/unit/rules
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { SubjectSchema } from "#gen/taskboard/v1/common_pb.ts";
import {
    assertAssigneeCanView,
    assertMayGrantNested,
    assertNotOrganizationOwner,
    assertSubjectInOrganization,
    readGrantSubject,
    spiceSubjectOf,
} from "../../src/acl/rules.ts";
import type { CheckItem, RelationshipQuery, SpiceDb } from "../../src/spicedb/client.ts";

/** A SpiceDb whose checks answer `allowed` and whose reads return `links` matches, recording every question. */
function fakeSpiceDb(options: { allowed?: boolean; links?: number } = {}) {
    const checks: CheckItem[] = [];
    const reads: RelationshipQuery[] = [];
    const unused = async (): Promise<never> => {
        throw new Error("this rule must not call that operation");
    };
    const spicedb: SpiceDb = {
        async check(item) {
            checks.push(item);
            return options.allowed ?? false;
        },
        checkBulk: unused,
        lookupResources: unused,
        async readRelationships(query) {
            reads.push(query);
            return Array.from({ length: options.links ?? 0 }, () => ({
                resource: { type: query.resourceType, id: query.resourceId ?? "" },
                relation: query.relation ?? "",
                subject: { type: query.subjectType ?? "", id: query.subjectId ?? "" },
            }));
        },
        writeRelationships: unused,
        deleteRelationships: unused,
    };
    return { spicedb, checks, reads };
}

async function codeOf(call: Promise<unknown> | (() => unknown)): Promise<Code | undefined> {
    try {
        await (typeof call === "function" ? call() : call);
        return undefined;
    } catch (error) {
        return ConnectError.from(error).code;
    }
}

describe("readGrantSubject", () => {
    it("reads a user", () => {
        const subject = create(SubjectSchema, { kind: { case: "userId", value: "alice-sub" } });
        assert.deepEqual(readGrantSubject(subject), { kind: "user", id: "alice-sub" });
    });

    it("reads a team", () => {
        const subject = create(SubjectSchema, { kind: { case: "teamId", value: "team-1" } });
        assert.deepEqual(readGrantSubject(subject), { kind: "team", id: "team-1" });
    });

    for (const [name, subject] of [
        ["no subject", undefined],
        ["a subject with neither user nor team", create(SubjectSchema)],
        ["an empty user id", create(SubjectSchema, { kind: { case: "userId", value: "" } })],
        ["a user id with a space", create(SubjectSchema, { kind: { case: "userId", value: "a b" } })],
        ["an empty team id", create(SubjectSchema, { kind: { case: "teamId", value: "" } })],
    ] as const) {
        it(`answers INVALID_ARGUMENT for ${name}`, async () => {
            assert.equal(await codeOf(() => readGrantSubject(subject)), Code.InvalidArgument);
        });
    }
});

describe("spiceSubjectOf", () => {
    it("points a user at the user", () => {
        assert.deepEqual(spiceSubjectOf({ kind: "user", id: "u1" }), { type: "user", id: "u1" });
    });

    it("points a team at the set of its members, so joining and leaving take effect", () => {
        assert.deepEqual(spiceSubjectOf({ kind: "team", id: "t1" }), { type: "team", id: "t1", relation: "member" });
    });
});

describe("assertSubjectInOrganization", () => {
    it("accepts a user who is a member of the object's organization, asking about that organization and that user", async () => {
        const { spicedb, checks } = fakeSpiceDb({ allowed: true });
        await assertSubjectInOrganization(spicedb, "org-a", { kind: "user", id: "bob" });
        assert.deepEqual(checks, [
            {
                resource: { type: "organization", id: "org-a" },
                permission: "is_member",
                subject: { type: "user", id: "bob" },
            },
        ]);
    });

    it("refuses a user outside the organization with INVALID_ARGUMENT", async () => {
        const { spicedb } = fakeSpiceDb({ allowed: false });
        assert.equal(
            await codeOf(assertSubjectInOrganization(spicedb, "org-a", { kind: "user", id: "mallory" })),
            Code.InvalidArgument,
        );
    });

    it("accepts a team that carries the organization relation to the object's organization", async () => {
        const { spicedb, reads } = fakeSpiceDb({ links: 1 });
        await assertSubjectInOrganization(spicedb, "org-a", { kind: "team", id: "team-1" });
        assert.deepEqual(reads, [
            {
                resourceType: "team",
                resourceId: "team-1",
                relation: "organization",
                subjectType: "organization",
                subjectId: "org-a",
            },
        ]);
    });

    it("refuses a team of another organization with INVALID_ARGUMENT", async () => {
        const { spicedb } = fakeSpiceDb({ links: 0 });
        assert.equal(
            await codeOf(assertSubjectInOrganization(spicedb, "org-a", { kind: "team", id: "team-9" })),
            Code.InvalidArgument,
        );
    });
});

describe("assertMayGrantNested", () => {
    it("lets a caller through who holds full_nested on the object, asking about that object and that caller", async () => {
        const { spicedb, checks } = fakeSpiceDb({ allowed: true });
        await assertMayGrantNested(spicedb, { type: "project", id: "p1" }, "alice-sub");
        assert.deepEqual(checks, [
            {
                resource: { type: "project", id: "p1" },
                permission: "full_nested",
                subject: { type: "user", id: "alice-sub" },
            },
        ]);
    });

    it("answers PERMISSION_DENIED to a caller whose FULL does not reach the subtree", async () => {
        const { spicedb } = fakeSpiceDb({ allowed: false });
        assert.equal(
            await codeOf(assertMayGrantNested(spicedb, { type: "task", id: "t1" }, "alice-sub")),
            Code.PermissionDenied,
        );
    });
});

describe("assertAssigneeCanView", () => {
    it("accepts an assignee who can view the task, asking about the assignee and not the caller", async () => {
        const { spicedb, checks } = fakeSpiceDb({ allowed: true });
        await assertAssigneeCanView(spicedb, "t1", "bob");
        assert.deepEqual(checks, [
            { resource: { type: "task", id: "t1" }, permission: "view", subject: { type: "user", id: "bob" } },
        ]);
    });

    it("answers FAILED_PRECONDITION for an assignee who cannot view the task", async () => {
        const { spicedb } = fakeSpiceDb({ allowed: false });
        assert.equal(await codeOf(assertAssigneeCanView(spicedb, "t1", "bob")), Code.FailedPrecondition);
    });
});

describe("assertNotOrganizationOwner", () => {
    it("lets an operation through when the user is not the owner, looking at the owner relation of that organization and that user", async () => {
        const { spicedb, reads } = fakeSpiceDb({ links: 0 });
        await assertNotOrganizationOwner(spicedb, "org-a", "bob");
        assert.deepEqual(reads, [
            {
                resourceType: "organization",
                resourceId: "org-a",
                relation: "owner",
                subjectType: "user",
                subjectId: "bob",
            },
        ]);
    });

    it("answers FAILED_PRECONDITION when the user is the owner", async () => {
        const { spicedb } = fakeSpiceDb({ links: 1 });
        assert.equal(await codeOf(assertNotOrganizationOwner(spicedb, "org-a", "alice")), Code.FailedPrecondition);
    });
});
