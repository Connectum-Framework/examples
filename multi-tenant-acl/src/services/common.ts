/**
 * Pieces every service handler shares: who is calling, how a request id is
 * validated before it reaches Postgres or SpiceDB, how rows become messages, and
 * how the relationships of deleted objects are cleaned up.
 *
 * @module services/common
 */

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { getAuthContext } from "@connectum/auth";
import type { ObjectRef } from "#gen/taskboard/v1/common_pb.ts";
import { ObjectType } from "#gen/taskboard/v1/common_pb.ts";
import type { Organization } from "#gen/taskboard/v1/organization_service_pb.ts";
import { OrganizationSchema } from "#gen/taskboard/v1/organization_service_pb.ts";
import type { Project } from "#gen/taskboard/v1/project_service_pb.ts";
import { ProjectSchema } from "#gen/taskboard/v1/project_service_pb.ts";
import type { Task } from "#gen/taskboard/v1/task_service_pb.ts";
import { TaskSchema, TaskStatus } from "#gen/taskboard/v1/task_service_pb.ts";
import type { Team } from "#gen/taskboard/v1/team_service_pb.ts";
import { TeamSchema } from "#gen/taskboard/v1/team_service_pb.ts";
import { schemaTypeOf } from "../acl/objectTypes.ts";
import type { OrganizationRow, ProjectRow, TaskRow, TeamRow } from "../db/schema.ts";
import { TaskState } from "../db/schema.ts";
import type { SpiceDb } from "../spicedb/client.ts";
import type { SchemaType } from "../spicedb/names.ts";
import { isValidObjectId } from "../spicedb/names.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for the canonical textual form of a UUID, the only id shape the service creates. */
export function isUuid(value: string): boolean {
    return UUID_PATTERN.test(value);
}

/**
 * The caller's identity-provider subject.
 *
 * The interceptor chain has already rejected a call without one; the check here
 * keeps a handler from running with an empty identity if the chain is ever rewired.
 */
export function callerSubject(): string {
    const auth = getAuthContext();
    if (auth === undefined) {
        throw new ConnectError("authentication is required", Code.Unauthenticated);
    }
    return auth.subject;
}

/** `value` as a UUID; `INVALID_ARGUMENT` naming `field` otherwise. */
export function requireUuid(value: string, field: string): string {
    if (!isUuid(value)) {
        throw new ConnectError(`${field} must be a UUID`, Code.InvalidArgument);
    }
    return value;
}

/** A user id from a request; it must be usable as a SpiceDB object id. */
export function requireUserId(value: string, field: string): string {
    if (!isValidObjectId(value)) {
        throw new ConnectError(`${field} is empty or contains characters a user id cannot have`, Code.InvalidArgument);
    }
    return value;
}

/** A required, non-blank text field. */
export function requireText(value: string, field: string): string {
    if (value.trim() === "") {
        throw new ConnectError(`${field} must not be empty`, Code.InvalidArgument);
    }
    return value;
}

/**
 * The id of an ObjectRef that must name an object of `type`.
 *
 * Methods that carry a `check` rule have their reference validated by the ACL
 * interceptor already; this is for the references the interceptor does not read
 * (the lists, which only ask for identity) and for ids a handler takes from
 * other fields.
 */
export function refId(ref: ObjectRef | undefined, type: SchemaType, field: string): string {
    if (ref === undefined || schemaTypeOf(ref.type) !== type) {
        throw new ConnectError(`${field}.type must be ${type}`, Code.InvalidArgument);
    }
    return requireUuid(ref.id, `${field}.id`);
}

/** Type and id of an ObjectRef that may name one of `allowed`. */
export function refOf<T extends SchemaType>(
    ref: ObjectRef | undefined,
    allowed: readonly T[],
    field: string,
): { type: T; id: string } {
    const type = ref === undefined ? undefined : schemaTypeOf(ref.type);
    const match = allowed.find((candidate) => candidate === type);
    if (ref === undefined || match === undefined) {
        throw new ConnectError(`${field}.type must be one of: ${allowed.join(", ")}`, Code.InvalidArgument);
    }
    return { type: match, id: requireUuid(ref.id, `${field}.id`) };
}

/** The API type of a SpiceDB schema type that can appear in an ObjectRef. */
export function objectTypeOf(type: SchemaType): ObjectType {
    switch (type) {
        case "organization":
            return ObjectType.ORGANIZATION;
        case "project":
            return ObjectType.PROJECT;
        case "task":
            return ObjectType.TASK;
        default:
            return ObjectType.UNSPECIFIED;
    }
}

export function toOrganization(row: OrganizationRow): Organization {
    return create(OrganizationSchema, { id: row.id, name: row.name });
}

export function toTeam(row: TeamRow): Team {
    return create(TeamSchema, { id: row.id, organizationId: row.organizationId, name: row.name });
}

export function toProject(row: ProjectRow): Project {
    return create(ProjectSchema, {
        id: row.id,
        organizationId: row.organizationId,
        name: row.name,
        description: row.description,
    });
}

const STATUS_BY_STATE: Readonly<Record<TaskState, TaskStatus>> = {
    [TaskState.TODO]: TaskStatus.TODO,
    [TaskState.IN_PROGRESS]: TaskStatus.IN_PROGRESS,
    [TaskState.DONE]: TaskStatus.DONE,
};

const STATE_BY_STATUS: ReadonlyMap<TaskStatus, TaskState> = new Map([
    [TaskStatus.TODO, TaskState.TODO],
    [TaskStatus.IN_PROGRESS, TaskState.IN_PROGRESS],
    [TaskStatus.DONE, TaskState.DONE],
]);

/** The stored state for a wire status; `INVALID_ARGUMENT` for UNSPECIFIED and unknown values. */
export function stateOf(status: TaskStatus): TaskState {
    const state = STATE_BY_STATUS.get(status);
    if (state === undefined) {
        throw new ConnectError("status must be TODO, IN_PROGRESS or DONE", Code.InvalidArgument);
    }
    return state;
}

export function toTask(row: TaskRow): Task {
    return create(TaskSchema, {
        id: row.id,
        organizationId: row.organizationId,
        projectId: row.projectId,
        parentTaskId: row.parentTaskId ?? "",
        title: row.title,
        description: row.description,
        status: STATUS_BY_STATE[row.status],
        assignee: row.assigneeSubject ?? "",
    });
}

/**
 * Removes every relationship whose resource is one of `ids`, so no grant,
 * organization link or parent link survives its object.
 *
 * Relationships that name a deleted object as their *subject* exist only as the
 * `parent` link of its children, and the children are in the deleted set too.
 * The delete is idempotent: ids without relationships are skipped by SpiceDB.
 */
export async function deleteRelationshipsOf(spicedb: SpiceDb, type: SchemaType, ids: readonly string[]): Promise<void> {
    for (const id of ids) {
        await spicedb.deleteRelationships({ resourceType: type, resourceId: id });
    }
}
