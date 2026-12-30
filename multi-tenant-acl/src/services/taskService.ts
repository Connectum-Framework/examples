/**
 * TaskService: tasks under a project or under another task, up to {@link MAX_TASK_DEPTH} levels.
 *
 * The declared permission guards every call that names one object. The two lists
 * and the deletion need more: the lists narrow their result through SpiceDB, and
 * the deletion removes a whole subtree, in Postgres first and in SpiceDB after.
 *
 * @module services/taskService
 */

import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ServiceDefinition } from "@connectum/core";
import { defineService } from "@connectum/core";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
    AssignResponseSchema,
    CreateTaskResponseSchema,
    GetTaskResponseSchema,
    ListAccessibleTasksResponseSchema,
    ListChildrenResponseSchema,
    SetStatusResponseSchema,
    TaskService,
    UpdateTaskResponseSchema,
} from "#gen/taskboard/v1/task_service_pb.ts";
import { assertAssigneeCanView } from "../acl/rules.ts";
import type { Db } from "../db/client.ts";
import { projects, tasks } from "../db/schema.ts";
import type { SpiceDb } from "../spicedb/client.ts";
import { userSubject } from "../spicedb/client.ts";
import { Permission, Relation, SchemaType } from "../spicedb/names.ts";
import {
    callerSubject,
    deleteRelationshipsOf,
    isUuid,
    refId,
    refOf,
    requireText,
    requireUserId,
    stateOf,
    toTask,
} from "./common.ts";

/**
 * Deepest allowed task level: a task directly under a project is level 1, a sixth level is refused.
 *
 * Every parent link costs one step of SpiceDB's dispatch depth (`dispatch-max-depth`, default 50)
 * when a permission is inherited through the tree. Measured on SpiceDB v1.57.1, `view` through a
 * `viewer_tree` grant on the project already fails with `max depth exceeded` at level 45, and the
 * wider permissions (`full`, `work`) need more steps per level. Five levels keep every check far
 * below that budget and are about what a task board can display.
 */
export const MAX_TASK_DEPTH = 5;

/**
 * The recursive CTE both statements of `deleteTask` start with: every task of the subtree
 * rooted at `id`, the root included.
 */
function subtreeCte(id: string) {
    return sql`WITH RECURSIVE subtree AS (
        SELECT id, 1 AS depth FROM ${tasks} WHERE id = ${id}::uuid
        UNION ALL
        SELECT child.id, subtree.depth + 1 FROM ${tasks} AS child JOIN subtree ON child.parent_task_id = subtree.id
    )`;
}

/** What the service needs from the outside world. */
export interface TaskServiceDeps {
    readonly db: Db;
    readonly spicedb: SpiceDb;
}

export function createTaskService(deps: TaskServiceDeps): ServiceDefinition {
    const { db, spicedb } = deps;

    /** Where a new child of `parent` lands: its tenant, project and parent task; `undefined` when the parent has no row. */
    async function placeUnder(parent: { type: "project" | "task"; id: string }) {
        if (parent.type === SchemaType.project) {
            const [row] = await db
                .select({ organizationId: projects.organizationId, projectId: projects.id })
                .from(projects)
                .where(eq(projects.id, parent.id))
                .limit(1);
            return row && { ...row, parentTaskId: null };
        }
        const [row] = await db
            .select({ organizationId: tasks.organizationId, projectId: tasks.projectId })
            .from(tasks)
            .where(eq(tasks.id, parent.id))
            .limit(1);
        return row && { ...row, parentTaskId: parent.id };
    }

    /**
     * Level of a new child of the task `parentTaskId`: the length of the chain from that task up
     * to the project, plus one. Counted from the rows, so no stored value can drift. The chain of
     * a task never changes after it is created (`parent_task_id` is written only by the insert),
     * so two creates under the same parent read the same number and cannot jointly pass the limit.
     */
    async function levelOfChildOf(parentTaskId: string): Promise<number> {
        const rows = await db.execute<{ depth: number }>(sql`
            WITH RECURSIVE chain AS (
                SELECT id, parent_task_id, 1 AS depth FROM ${tasks} WHERE id = ${parentTaskId}::uuid
                UNION ALL
                SELECT up.id, up.parent_task_id, chain.depth + 1
                FROM ${tasks} AS up JOIN chain ON up.id = chain.parent_task_id
            )
            SELECT max(depth)::int AS depth FROM chain
        `);
        return (rows[0]?.depth ?? 0) + 1;
    }

    return defineService(TaskService, {
        async createTask(req) {
            const title = requireText(req.title, "title");
            const parent = refOf(req.parent, [SchemaType.project, SchemaType.task], "parent");
            // The tenant and the project come from the parent as stored, never from the request:
            // a caller cannot place a task into an organization or project of their choosing.
            const place = await placeUnder(parent);
            if (place === undefined) {
                throw new ConnectError(`${parent.type} not found`, Code.NotFound);
            }
            // After the access check (the interceptor) and before any write.
            const level = parent.type === SchemaType.project ? 1 : await levelOfChildOf(parent.id);
            if (level > MAX_TASK_DEPTH) {
                throw new ConnectError(
                    `tasks can be nested at most ${MAX_TASK_DEPTH} levels under a project`,
                    Code.FailedPrecondition,
                );
            }

            const id = randomUUID();
            // The row goes in before the links the access model inherits through (tenant and
            // parent), then the transaction commits. A SpiceDB failure rolls the row back; a commit
            // that fails after the write leaves links to an id with no row, which grant nothing
            // readable.
            const row = await db.transaction(async (tx) => {
                // Match DeleteProject's lock order. Waiting for the project's foreign-key
                // check at insert time could deadlock while we hold the parent task lock.
                const project = await tx
                    .select({ id: projects.id })
                    .from(projects)
                    .where(eq(projects.id, place.projectId))
                    .for("key share");
                if (project.length === 0) {
                    throw new ConnectError("project not found", Code.NotFound);
                }
                if (parent.type === SchemaType.task) {
                    // DeleteTask locks this row FOR UPDATE before taking its deletion snapshot.
                    const task = await tx
                        .select({ id: tasks.id })
                        .from(tasks)
                        .where(eq(tasks.id, parent.id))
                        .for("key share");
                    if (task.length === 0) {
                        throw new ConnectError("task not found", Code.NotFound);
                    }
                }
                const [inserted] = await tx
                    .insert(tasks)
                    .values({ id, ...place, title, description: req.description })
                    .returning();
                const resource = { type: SchemaType.task, id };
                await spicedb.writeRelationships([
                    {
                        operation: "touch",
                        resource,
                        relation: Relation.organization,
                        subject: { type: SchemaType.organization, id: place.organizationId },
                    },
                    {
                        operation: "touch",
                        resource,
                        relation: Relation.parent,
                        subject: { type: parent.type, id: parent.id },
                    },
                ]);
                return inserted;
            });
            if (row === undefined) {
                throw new ConnectError("task was not stored", Code.Internal);
            }
            return create(CreateTaskResponseSchema, { task: toTask(row) });
        },

        async getTask(req) {
            const id = refId(req.task, SchemaType.task, "task");
            const [row] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
            if (row === undefined) {
                throw new ConnectError("task not found", Code.NotFound);
            }
            return create(GetTaskResponseSchema, { task: toTask(row) });
        },

        async listChildren(req) {
            const parent = refOf(req.parent, [SchemaType.project, SchemaType.task], "parent");
            // The caller may read the parent (declared rule) but not necessarily every child: each
            // child is filtered through one bulk permission check.
            const children = await db
                .select()
                .from(tasks)
                .where(
                    parent.type === SchemaType.project
                        ? and(eq(tasks.projectId, parent.id), isNull(tasks.parentTaskId))
                        : eq(tasks.parentTaskId, parent.id),
                )
                .orderBy(asc(tasks.title), asc(tasks.id));
            const subject = userSubject(callerSubject());
            const visible = await spicedb.checkBulk(
                children.map((child) => ({
                    resource: { type: SchemaType.task, id: child.id },
                    permission: Permission.view,
                    subject,
                })),
            );
            return create(ListChildrenResponseSchema, {
                tasks: children.filter((_, index) => visible[index]).map(toTask),
            });
        },

        async listAccessibleTasks(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            // The lookup answers for the whole graph, including tasks whose parents the caller
            // cannot read. Every permission is intersected with organization membership, so a
            // caller who is not a member of this organization gets nothing from it.
            const ids = (
                await spicedb.lookupResources({
                    resourceType: SchemaType.task,
                    permission: Permission.view,
                    subject: userSubject(callerSubject()),
                })
            ).filter(isUuid);
            const rows =
                ids.length === 0
                    ? []
                    : await db
                          .select()
                          .from(tasks)
                          .where(and(inArray(tasks.id, ids), eq(tasks.organizationId, organizationId)))
                          .orderBy(asc(tasks.title), asc(tasks.id));
            return create(ListAccessibleTasksResponseSchema, { tasks: rows.map(toTask) });
        },

        async setStatus(req) {
            const id = refId(req.task, SchemaType.task, "task");
            const status = stateOf(req.status);
            const [row] = await db.update(tasks).set({ status }).where(eq(tasks.id, id)).returning();
            if (row === undefined) {
                throw new ConnectError("task not found", Code.NotFound);
            }
            return create(SetStatusResponseSchema, { task: toTask(row) });
        },

        async assign(req) {
            const id = refId(req.task, SchemaType.task, "task");
            // An empty assignee clears the field; anything else must be a user who can read the task.
            const assignee = req.assignee === "" ? null : requireUserId(req.assignee, "assignee");
            if (assignee !== null) {
                await assertAssigneeCanView(spicedb, id, assignee);
            }
            const [row] = await db.update(tasks).set({ assigneeSubject: assignee }).where(eq(tasks.id, id)).returning();
            if (row === undefined) {
                throw new ConnectError("task not found", Code.NotFound);
            }
            return create(AssignResponseSchema, { task: toTask(row) });
        },

        async updateTask(req) {
            const id = refId(req.task, SchemaType.task, "task");
            const title = requireText(req.title, "title");
            const [row] = await db
                .update(tasks)
                .set({ title, description: req.description })
                .where(eq(tasks.id, id))
                .returning();
            if (row === undefined) {
                throw new ConnectError("task not found", Code.NotFound);
            }
            return create(UpdateTaskResponseSchema, { task: toTask(row) });
        },

        async deleteTask(req) {
            const id = refId(req.task, SchemaType.task, "task");
            const removed = await db.transaction(async (tx) => {
                // Exclude DeleteProject before touching any task. Other subtree
                // deletions and creators can share this project lock.
                const project = await tx.execute(sql`
                    SELECT id FROM ${projects}
                    WHERE id = (SELECT project_id FROM ${tasks} WHERE id = ${id}::uuid)
                    FOR KEY SHARE
                `);
                if (project.length === 0) return [];

                // A child committed while FOR UPDATE waits is invisible to that statement.
                // It can itself become a parent before DELETE, leaving a cascaded grandchild
                // outside RETURNING. Revisit the subtree with fresh READ COMMITTED snapshots.
                // Locked rows cannot disappear or change parents, so an unchanged count means
                // every potential parent was already locked before this snapshot.
                let count = 0;
                while (true) {
                    // Overlapping subtrees share a root. Both deletions must
                    // reach it before locking any of its descendants.
                    const locked = await tx.execute(sql`
                        ${subtreeCte(id)}
                        SELECT t.id FROM ${tasks} AS t JOIN subtree ON subtree.id = t.id
                        ORDER BY subtree.depth, t.id FOR UPDATE OF t
                    `);
                    if (locked.length === count) break;
                    count = locked.length;
                }
                return tx.execute<{ id: string }>(
                    sql`${subtreeCte(id)} DELETE FROM ${tasks} WHERE id IN (SELECT id FROM subtree) RETURNING id`,
                );
            });
            const ids = removed.map((row) => row.id);
            // After the commit the relationships of every dead id go. If this fails the rows are
            // already gone and the leftovers grant nothing readable; repeating the call removes
            // this task's own relationships (its descendants' ids are no longer known).
            await deleteRelationshipsOf(spicedb, SchemaType.task, ids.includes(id) ? ids : [...ids, id]);
            if (!ids.includes(id)) {
                throw new ConnectError("task not found", Code.NotFound);
            }
            return {};
        },
    });
}
