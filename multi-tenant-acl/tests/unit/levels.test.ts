/**
 * Level mapping: every grant the API accepts lands on its own relation, every
 * relation maps back to the grant that wrote it, and no combination the model
 * cannot express gets through.
 *
 * @module tests/unit/levels
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Code, ConnectError } from "@connectrpc/connect";
import { AccessLevel } from "#gen/taskboard/v1/common_pb.ts";
import type { GrantLevel } from "../../src/acl/levels.ts";
import { grantForRelation, relationForGrant } from "../../src/acl/levels.ts";

/** The eight valid grants and the relation each must produce. */
const VALID: ReadonlyArray<{ grant: GrantLevel; relation: string }> = [
    { grant: { level: AccessLevel.READ, canAddChildren: false, includeNested: false }, relation: "viewer" },
    { grant: { level: AccessLevel.READ, canAddChildren: false, includeNested: true }, relation: "viewer_tree" },
    { grant: { level: AccessLevel.WORK, canAddChildren: false, includeNested: false }, relation: "worker" },
    { grant: { level: AccessLevel.WORK, canAddChildren: false, includeNested: true }, relation: "worker_tree" },
    { grant: { level: AccessLevel.WORK, canAddChildren: true, includeNested: false }, relation: "worker_plus" },
    { grant: { level: AccessLevel.WORK, canAddChildren: true, includeNested: true }, relation: "worker_plus_tree" },
    { grant: { level: AccessLevel.FULL, canAddChildren: false, includeNested: false }, relation: "editor" },
    { grant: { level: AccessLevel.FULL, canAddChildren: false, includeNested: true }, relation: "editor_tree" },
];

/** The generated enum is an `as const` object with no reverse lookup. */
function levelName(level: AccessLevel): string {
    return Object.entries(AccessLevel).find(([, value]) => value === level)?.[0] ?? String(level);
}

function invalidArgument(error: unknown): boolean {
    return error instanceof ConnectError && error.code === Code.InvalidArgument;
}

describe("relationForGrant", () => {
    for (const { grant, relation } of VALID) {
        it(`level ${levelName(grant.level)}, children ${grant.canAddChildren}, nested ${grant.includeNested} is stored as ${relation}`, () => {
            assert.equal(relationForGrant(grant), relation);
        });
    }

    it("gives each of the eight grants a different relation", () => {
        assert.equal(new Set(VALID.map(({ grant }) => relationForGrant(grant))).size, 8);
    });

    for (const level of [AccessLevel.READ, AccessLevel.FULL]) {
        for (const includeNested of [false, true]) {
            it(`rejects can_add_children with ${levelName(level)} (nested ${includeNested}) as INVALID_ARGUMENT`, () => {
                assert.throws(() => relationForGrant({ level, canAddChildren: true, includeNested }), invalidArgument);
            });
        }
    }

    for (const canAddChildren of [false, true]) {
        for (const includeNested of [false, true]) {
            it(`rejects the unspecified level (children ${canAddChildren}, nested ${includeNested}) as INVALID_ARGUMENT`, () => {
                assert.throws(
                    () => relationForGrant({ level: AccessLevel.UNSPECIFIED, canAddChildren, includeNested }),
                    invalidArgument,
                );
            });
        }
    }

    it("rejects a level number outside the enum as INVALID_ARGUMENT", () => {
        assert.throws(
            () => relationForGrant({ level: 99 as AccessLevel, canAddChildren: false, includeNested: false }),
            invalidArgument,
        );
    });
});

describe("grantForRelation", () => {
    for (const { grant, relation } of VALID) {
        it(`${relation} lists back as level ${levelName(grant.level)}, children ${grant.canAddChildren}, nested ${grant.includeNested}`, () => {
            assert.deepEqual(grantForRelation(relation), grant);
        });
    }

    it("round-trips every valid grant", () => {
        for (const { grant } of VALID) {
            assert.deepEqual(grantForRelation(relationForGrant(grant)), grant);
        }
    });

    for (const relation of [
        "",
        "organization",
        "parent",
        "member",
        "_tree",
        "viewer_tree_tree",
        "worker_plus_plus",
        "Viewer",
    ]) {
        it(`reports "${relation}" as INTERNAL: it is not a grant relation`, () => {
            assert.throws(
                () => grantForRelation(relation),
                (error: unknown) => error instanceof ConnectError && error.code === Code.Internal,
            );
        });
    }
});
