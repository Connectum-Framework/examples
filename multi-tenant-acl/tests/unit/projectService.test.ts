/**
 * DeleteProject takes its row lock before it deletes anything.
 *
 * The fake database records the statements of the transaction in order. A test that only
 * checked the final state could not see the defect this catches: without the lock, a
 * CreateTask that commits between "delete the tasks" and "delete the project" is removed by
 * the foreign-key cascade, its id never reaches the list of tasks whose relationships are
 * cleaned up, and the relationships stay in SpiceDB. The lock itself is a Postgres
 * guarantee; this test pins that the handler asks for it first and for the right row mode.
 *
 * @module tests/unit/projectService
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { createMockAuthContext, withAuthContext } from "@connectum/auth/testing";
import { ObjectType } from "#gen/taskboard/v1/common_pb.ts";
import { ProjectService } from "#gen/taskboard/v1/project_service_pb.ts";
import type { Db } from "../../src/db/client.ts";
import { projects, tasks } from "../../src/db/schema.ts";
import { createProjectService } from "../../src/services/projectService.ts";
import type { RelationshipQuery, SpiceDb } from "../../src/spicedb/client.ts";

const PROJECT = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333";

/** Records every statement of the transaction; only the ones DeleteProject uses are implemented. */
function recordingDb(operations: string[]): Db {
    const tx = {
        select: () => ({
            from: (table: unknown) => ({
                where: () => ({
                    for: async (mode: string) => {
                        operations.push(`lock ${table === projects ? "project" : "?"} for ${mode}`);
                        return [{ id: PROJECT }];
                    },
                }),
            }),
        }),
        delete: (table: unknown) => ({
            where: () => ({
                returning: async () => {
                    operations.push(`delete ${table === tasks ? "tasks" : table === projects ? "project" : "?"}`);
                    return table === tasks ? [{ id: TASK }] : [{ id: PROJECT }];
                },
            }),
        }),
    };
    return { transaction: async (work: (tx: unknown) => Promise<unknown>) => work(tx) } as unknown as Db;
}

describe("ProjectService.deleteProject", () => {
    it("locks the project row for update, then deletes its tasks, then the project, then the relationships", async () => {
        const operations: string[] = [];
        const removed: RelationshipQuery[] = [];
        const unused = async (): Promise<never> => {
            throw new Error("deleteProject must not call this operation");
        };
        const spicedb: SpiceDb = {
            check: unused,
            checkBulk: unused,
            lookupResources: unused,
            readRelationships: unused,
            writeRelationships: unused,
            async deleteRelationships(query) {
                operations.push(`spicedb delete ${query.resourceType}`);
                removed.push(query);
            },
        };
        const definition = createProjectService({ db: recordingDb(operations), spicedb });
        const transport = createRouterTransport((router) => {
            definition.register(router, { wrapHandlers: (_descriptor, handlers) => handlers as never });
        });
        const client = createClient(ProjectService, transport);

        await withAuthContext(createMockAuthContext({ subject: "alice" }), () =>
            client.deleteProject({ project: { type: ObjectType.PROJECT, id: PROJECT } }),
        );

        assert.deepEqual(operations, [
            "lock project for update",
            "delete tasks",
            "delete project",
            "spicedb delete task",
            "spicedb delete project",
        ]);
        assert.deepEqual(
            removed.map((query) => [query.resourceType, query.resourceId]),
            [
                ["task", TASK],
                ["project", PROJECT],
            ],
        );
    });
});
