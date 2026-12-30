/**
 * Access rules that the permission declared in the proto contract cannot express
 * on its own. The ACL interceptor has already proved the caller holds the
 * declared permission; these checks look at the other side of the operation: who
 * receives a grant, whether the caller may hand out a whole subtree, and whether
 * an assignee can see the task.
 *
 * They take the SpiceDB operations as a parameter and touch no database, so they
 * run against a fake in unit tests.
 *
 * @module acl/rules
 */

import { Code, ConnectError } from "@connectrpc/connect";
import type { Subject } from "#gen/taskboard/v1/common_pb.ts";
import type { ObjectRef, SpiceDb, SubjectRef } from "../spicedb/client.ts";
import { userSubject } from "../spicedb/client.ts";
import { isValidObjectId, Permission, Relation, SchemaType, TEAM_MEMBER_SUBJECT_RELATION } from "../spicedb/names.ts";

/** Who receives a grant, after the request's `oneof` has been read. */
export type GrantSubject =
    | { readonly kind: "user"; readonly id: string }
    | { readonly kind: "team"; readonly id: string };

/**
 * Reads the grant subject out of the request.
 *
 * @throws ConnectError `INVALID_ARGUMENT` when neither a user nor a team is set,
 *         or the id cannot be a SpiceDB object id.
 */
export function readGrantSubject(subject: Subject | undefined): GrantSubject {
    const kind = subject?.kind;
    if (kind === undefined || kind.case === undefined) {
        throw new ConnectError("grant.subject must name a user or a team", Code.InvalidArgument);
    }
    const field = kind.case === "userId" ? "grant.subject.user_id" : "grant.subject.team_id";
    if (!isValidObjectId(kind.value)) {
        throw new ConnectError(`${field} is empty or contains characters an id cannot have`, Code.InvalidArgument);
    }
    return kind.case === "userId" ? { kind: "user", id: kind.value } : { kind: "team", id: kind.value };
}

/** The SpiceDB subject a grant relation points at: a user, or the members of a team. */
export function spiceSubjectOf(subject: GrantSubject): SubjectRef {
    return subject.kind === "user"
        ? userSubject(subject.id)
        : { type: SchemaType.team, id: subject.id, relation: TEAM_MEMBER_SUBJECT_RELATION };
}

/**
 * Refuses a grant whose subject lives outside the object's organization.
 *
 * A user must be a member (or admin) of the organization. A team must carry the
 * `organization` relation to it. The model's intersection with organization
 * membership would make a foreign grant inert anyway; refusing it up front keeps
 * the store free of grants that can never work and tells the caller why.
 *
 * @throws ConnectError `INVALID_ARGUMENT`; nothing has been written.
 */
export async function assertSubjectInOrganization(
    spicedb: SpiceDb,
    organizationId: string,
    subject: GrantSubject,
): Promise<void> {
    const organization: ObjectRef = { type: SchemaType.organization, id: organizationId };
    if (subject.kind === "user") {
        const member = await spicedb.check({
            resource: organization,
            permission: Permission.isMember,
            subject: userSubject(subject.id),
        });
        if (!member) {
            throw new ConnectError("the user is not a member of the object's organization", Code.InvalidArgument);
        }
        return;
    }
    const links = await spicedb.readRelationships({
        resourceType: SchemaType.team,
        resourceId: subject.id,
        relation: Relation.organization,
        subjectType: SchemaType.organization,
        subjectId: organizationId,
    });
    if (links.length === 0) {
        throw new ConnectError("the team does not belong to the object's organization", Code.InvalidArgument);
    }
}

/**
 * Lets a grant or revoke with "include nested" through only for a caller whose
 * FULL reaches the subtree, or an organization admin (`full_nested`). A caller
 * whose FULL is local to the object has `full` but not `full_nested`.
 *
 * @throws ConnectError `PERMISSION_DENIED`. The caller already holds `full`, so
 *         it can see the object and nothing is revealed by this answer.
 */
export async function assertMayGrantNested(spicedb: SpiceDb, object: ObjectRef, callerSub: string): Promise<void> {
    const allowed = await spicedb.check({
        resource: object,
        permission: Permission.fullNested,
        subject: userSubject(callerSub),
    });
    if (!allowed) {
        throw new ConnectError(
            "a grant that includes nested objects needs FULL access that itself reaches the subtree",
            Code.PermissionDenied,
        );
    }
}

/**
 * Refuses an operation aimed at the owner of the organization: removing the owner
 * or changing the owner's role. It holds whoever calls, the owner included.
 *
 * @throws ConnectError `FAILED_PRECONDITION`; nothing has been written.
 */
export async function assertNotOrganizationOwner(
    spicedb: SpiceDb,
    organizationId: string,
    userId: string,
): Promise<void> {
    const links = await spicedb.readRelationships({
        resourceType: SchemaType.organization,
        resourceId: organizationId,
        relation: Relation.owner,
        subjectType: SchemaType.user,
        subjectId: userId,
    });
    if (links.length > 0) {
        throw new ConnectError("the owner of the organization cannot be removed or demoted", Code.FailedPrecondition);
    }
}

/**
 * Refuses an assignee who cannot read the task: assigning a task to someone who
 * would never see it hides the work from the person responsible for it.
 *
 * @throws ConnectError `FAILED_PRECONDITION`; the assignee is unchanged.
 */
export async function assertAssigneeCanView(spicedb: SpiceDb, taskId: string, assignee: string): Promise<void> {
    const canView = await spicedb.check({
        resource: { type: SchemaType.task, id: taskId },
        permission: Permission.view,
        subject: userSubject(assignee),
    });
    if (!canView) {
        throw new ConnectError("the assignee cannot read this task", Code.FailedPrecondition);
    }
}
