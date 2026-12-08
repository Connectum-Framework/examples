/**
 * AccessService: grants on projects and tasks.
 *
 * The declared rule has already proved the caller holds FULL on the object. The
 * handler adds what that permission cannot say: handing out a whole subtree needs
 * FULL that reaches it, and a grant may only name a user or team of the object's
 * organization.
 *
 * @module services/accessService
 */

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ServiceDefinition } from "@connectum/core";
import { defineService } from "@connectum/core";
import { eq } from "drizzle-orm";
import {
    AccessService,
    GrantAccessResponseSchema,
    ListGrantsResponseSchema,
    RevokeAccessResponseSchema,
} from "#gen/taskboard/v1/access_service_pb.ts";
import type { Grant, ObjectRef } from "#gen/taskboard/v1/common_pb.ts";
import { GrantSchema } from "#gen/taskboard/v1/common_pb.ts";
import { grantForRelation, relationForGrant } from "../acl/levels.ts";
import { assertMayGrantNested, assertSubjectInOrganization, readGrantSubject, spiceSubjectOf } from "../acl/rules.ts";
import type { Db } from "../db/client.ts";
import { projects, tasks } from "../db/schema.ts";
import type { SpiceDb, ObjectRef as SpiceObject } from "../spicedb/client.ts";
import { Relation, SchemaType, TEAM_MEMBER_SUBJECT_RELATION } from "../spicedb/names.ts";
import { callerSubject, refOf } from "./common.ts";

/** What the service needs from the outside world. */
export interface AccessServiceDeps {
    readonly db: Db;
    readonly spicedb: SpiceDb;
}

/** Relations that tie an object into the tree and the tenant; they are not grants. */
const STRUCTURAL_RELATIONS: ReadonlySet<string> = new Set([Relation.organization, Relation.parent]);

export function createAccessService(deps: AccessServiceDeps): ServiceDefinition {
    const { db, spicedb } = deps;

    /** The organization an object belongs to, as stored; `NOT_FOUND` when the object has no row. */
    async function organizationOf(object: SpiceObject): Promise<string> {
        const [row] =
            object.type === SchemaType.project
                ? await db
                      .select({ organizationId: projects.organizationId })
                      .from(projects)
                      .where(eq(projects.id, object.id))
                      .limit(1)
                : await db
                      .select({ organizationId: tasks.organizationId })
                      .from(tasks)
                      .where(eq(tasks.id, object.id))
                      .limit(1);
        if (row === undefined) {
            throw new ConnectError(`${object.type} not found`, Code.NotFound);
        }
        return row.organizationId;
    }

    /** Parses and checks what a grant and a revoke have in common; nothing is written. */
    async function prepare(request: { object?: ObjectRef; grant?: Grant }) {
        const object = refOf(request.object, [SchemaType.project, SchemaType.task], "object");
        if (request.grant === undefined) {
            throw new ConnectError("grant is required", Code.InvalidArgument);
        }
        const grant = request.grant;
        const relation = relationForGrant(grant);
        const subject = readGrantSubject(grant.subject);
        if (grant.includeNested) {
            await assertMayGrantNested(spicedb, object, callerSubject());
        }
        return { object, relation, subject };
    }

    return defineService(AccessService, {
        async grantAccess(req) {
            const { object, relation, subject } = await prepare(req);
            await assertSubjectInOrganization(spicedb, await organizationOf(object), subject);
            // TOUCH: repeating the same grant stores it once.
            await spicedb.writeRelationships([
                { operation: "touch", resource: object, relation, subject: spiceSubjectOf(subject) },
            ]);
            return create(GrantAccessResponseSchema);
        },

        async revokeAccess(req) {
            const { object, relation, subject } = await prepare(req);
            // The subject is not checked against the organization here: a grant that outlived a
            // removed member must stay revocable. Deleting a relationship that is not there is
            // not an error.
            await spicedb.writeRelationships([
                { operation: "delete", resource: object, relation, subject: spiceSubjectOf(subject) },
            ]);
            return create(RevokeAccessResponseSchema);
        },

        async listGrants(req) {
            const object = refOf(req.object, [SchemaType.project, SchemaType.task], "object");
            const stored = await spicedb.readRelationships({ resourceType: object.type, resourceId: object.id });
            const grants: Grant[] = [];
            for (const rel of stored) {
                if (STRUCTURAL_RELATIONS.has(rel.relation)) {
                    continue;
                }
                const level = grantForRelation(rel.relation);
                const isUser = rel.subject.type === SchemaType.user && rel.subject.relation === undefined;
                const isTeam =
                    rel.subject.type === SchemaType.team && rel.subject.relation === TEAM_MEMBER_SUBJECT_RELATION;
                if (!isUser && !isTeam) {
                    throw new ConnectError(
                        `grant on ${object.type} ${object.id} has a subject this service never writes`,
                        Code.Internal,
                    );
                }
                grants.push(
                    create(GrantSchema, {
                        subject: {
                            kind: isUser
                                ? { case: "userId", value: rel.subject.id }
                                : { case: "teamId", value: rel.subject.id },
                        },
                        ...level,
                    }),
                );
            }
            grants.sort((a, b) => grantKey(a).localeCompare(grantKey(b)));
            return create(ListGrantsResponseSchema, { grants });
        },
    });
}

/** Stable order for ListGrants: by subject, then level and flags. */
function grantKey(grant: Grant): string {
    const subject = grant.subject?.kind;
    const who = subject?.case === undefined ? "" : `${subject.case}:${subject.value}`;
    return `${who}|${grant.level}|${grant.canAddChildren}|${grant.includeNested}`;
}
