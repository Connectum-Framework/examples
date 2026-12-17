/**
 * ProjectService: the roots of task trees.
 *
 * Reads and changes of one project are guarded by the declared permission before
 * the handler runs. The list has no single object to check, so it asks SpiceDB
 * which projects the caller may read and loads only those rows.
 *
 * @module services/projectService
 */

import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ServiceDefinition } from "@connectum/core";
import { defineService } from "@connectum/core";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
    CreateProjectResponseSchema,
    GetProjectResponseSchema,
    ListProjectsResponseSchema,
    ProjectService,
    UpdateProjectResponseSchema,
} from "#gen/taskboard/v1/project_service_pb.ts";
import type { Db } from "../db/client.ts";
import { projects, tasks } from "../db/schema.ts";
import type { SpiceDb } from "../spicedb/client.ts";
import { userSubject } from "../spicedb/client.ts";
import { Permission, Relation, SchemaType } from "../spicedb/names.ts";
import { callerSubject, deleteRelationshipsOf, isUuid, refId, requireText, toProject } from "./common.ts";

/** What the service needs from the outside world. */
export interface ProjectServiceDeps {
    readonly db: Db;
    readonly spicedb: SpiceDb;
}

export function createProjectService(deps: ProjectServiceDeps): ServiceDefinition {
    const { db, spicedb } = deps;

    return defineService(ProjectService, {
        async createProject(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            const name = requireText(req.name, "name");
            const id = randomUUID();
            // Row first, then the link that places the project inside the tenant, then commit:
            // a SpiceDB failure rolls the row back. A commit that fails after the write leaves a
            // link to an id with no row, which grants nothing readable.
            const row = await db.transaction(async (tx) => {
                const [inserted] = await tx
                    .insert(projects)
                    .values({ id, organizationId, name, description: req.description })
                    .returning();
                await spicedb.writeRelationships([
                    {
                        operation: "touch",
                        resource: { type: SchemaType.project, id },
                        relation: Relation.organization,
                        subject: { type: SchemaType.organization, id: organizationId },
                    },
                ]);
                return inserted;
            });
            if (row === undefined) {
                throw new ConnectError("project was not stored", Code.Internal);
            }
            return create(CreateProjectResponseSchema, { project: toProject(row) });
        },

        async getProject(req) {
            const id = refId(req.project, SchemaType.project, "project");
            const [row] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
            if (row === undefined) {
                throw new ConnectError("project not found", Code.NotFound);
            }
            return create(GetProjectResponseSchema, { project: toProject(row) });
        },

        async listProjects(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            // Every permission is intersected with organization membership, so a caller who is
            // not a member of this organization gets no ids from it and an empty list.
            const ids = (
                await spicedb.lookupResources({
                    resourceType: SchemaType.project,
                    permission: Permission.view,
                    subject: userSubject(callerSubject()),
                })
            ).filter(isUuid);
            const rows =
                ids.length === 0
                    ? []
                    : await db
                          .select()
                          .from(projects)
                          .where(and(inArray(projects.id, ids), eq(projects.organizationId, organizationId)))
                          .orderBy(asc(projects.name), asc(projects.id));
            return create(ListProjectsResponseSchema, { projects: rows.map(toProject) });
        },

        async updateProject(req) {
            const id = refId(req.project, SchemaType.project, "project");
            const name = requireText(req.name, "name");
            const [row] = await db
                .update(projects)
                .set({ name, description: req.description })
                .where(eq(projects.id, id))
                .returning();
            if (row === undefined) {
                throw new ConnectError("project not found", Code.NotFound);
            }
            return create(UpdateProjectResponseSchema, { project: toProject(row) });
        },

        async deleteProject(req) {
            const id = refId(req.project, SchemaType.project, "project");
            // Rows go first and in one transaction. Every task of the project carries its
            // project id, so no recursion is needed to find them all.
            const { taskIds, deleted } = await db.transaction(async (tx) => {
                // Lock the project row first. A concurrent CreateTask holds a key-share lock on it
                // through its foreign key, so it waits here until this transaction ends. Without the
                // lock, a task inserted after the next statement would be removed by the project's
                // cascade without its id ever reaching `taskIds`, and its relationships would stay.
                await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).for("update");
                const removedTasks = await tx.delete(tasks).where(eq(tasks.projectId, id)).returning({ id: tasks.id });
                const removedProjects = await tx
                    .delete(projects)
                    .where(eq(projects.id, id))
                    .returning({ id: projects.id });
                return { taskIds: removedTasks.map((row) => row.id), deleted: removedProjects.length > 0 };
            });
            // After the commit the relationships of the dead ids go. If this fails, the rows are
            // already gone and the leftovers grant nothing readable; repeating the call removes
            // the project's own relationships (its tasks' ids are no longer known after commit).
            await deleteRelationshipsOf(spicedb, SchemaType.task, taskIds);
            await deleteRelationshipsOf(spicedb, SchemaType.project, [id]);
            if (!deleted) {
                throw new ConnectError("project not found", Code.NotFound);
            }
            return {};
        },
    });
}
