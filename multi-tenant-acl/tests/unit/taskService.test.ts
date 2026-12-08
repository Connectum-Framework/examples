/**
 * The depth limit of CreateTask: a task directly under a project is level 1, level 5 is the
 * deepest allowed, and a sixth level is refused with FAILED_PRECONDITION before anything is
 * written to Postgres or SpiceDB.
 *
 * The fake database answers the ancestor count with a number the test sets, so these tests
 * pin what the handler does with the count (accept, refuse, write nothing). That the SQL
 * counts the right chain is shown by runbook `17-task-depth` against real Postgres.
 *
 * @module tests/unit/taskService
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { createMockAuthContext, withAuthContext } from "@connectum/auth/testing";
import { ObjectType } from "#gen/taskboard/v1/common_pb.ts";
import { TaskService } from "#gen/taskboard/v1/task_service_pb.ts";
import type { Db } from "../../src/db/client.ts";
import { createTaskService, MAX_TASK_DEPTH } from "../../src/services/taskService.ts";
import type { RelationshipChange, SpiceDb } from "../../src/spicedb/client.ts";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const PARENT = "33333333-3333-4333-8333-333333333333";

/** A Db whose parent lookup finds a row, whose ancestor count is `ancestors`, and that records every write. */
function fakeDb(ancestors: number, writes: string[]): Db {
    const parentRow = [{ organizationId: ORG, projectId: PROJECT }];
    const tx = {
        insert: () => ({
            values: (values: Record<string, unknown>) => ({
                returning: async () => {
                    writes.push("insert task");
                    return [{ description: "", status: "todo", assigneeSubject: null, ...values }];
                },
            }),
        }),
    };
    return {
        select: () => ({ from: () => ({ where: () => ({ limit: async () => parentRow }) }) }),
        execute: async () => [{ depth: ancestors }],
        transaction: async (work: (tx: unknown) => Promise<unknown>) => work(tx),
    } as unknown as Db;
}

function clientFor(ancestors: number) {
    const writes: string[] = [];
    const unused = async (): Promise<never> => {
        throw new Error("createTask must not call this operation");
    };
    const spicedb: SpiceDb = {
        check: unused,
        checkBulk: unused,
        lookupResources: unused,
        readRelationships: unused,
        deleteRelationships: unused,
        async writeRelationships(changes: readonly RelationshipChange[]) {
            writes.push(`spicedb write ${changes.length}`);
        },
    };
    const definition = createTaskService({ db: fakeDb(ancestors, writes), spicedb });
    const transport = createRouterTransport((router) => {
        definition.register(router, { wrapHandlers: (_descriptor, handlers) => handlers as never });
    });
    const client = createClient(TaskService, transport);
    const create = (parent: { type: ObjectType; id: string }) =>
        withAuthContext(createMockAuthContext({ subject: "alice" }), () => client.createTask({ parent, title: "t" }));
    return { create, writes };
}

describe("TaskService.createTask depth limit", () => {
    it("allows five levels", () => {
        assert.equal(MAX_TASK_DEPTH, 5);
    });

    it("accepts a task directly under a project (level 1) without counting ancestors", async () => {
        const { create, writes } = clientFor(Number.NaN);
        await create({ type: ObjectType.PROJECT, id: PROJECT });
        assert.deepEqual(writes, ["insert task", "spicedb write 2"]);
    });

    it("accepts level 5: the parent is a level-4 task, four tasks in its chain", async () => {
        const { create, writes } = clientFor(MAX_TASK_DEPTH - 1);
        await create({ type: ObjectType.TASK, id: PARENT });
        assert.deepEqual(writes, ["insert task", "spicedb write 2"]);
    });

    it("refuses level 6 with FAILED_PRECONDITION naming the limit, and writes nothing", async () => {
        const { create, writes } = clientFor(MAX_TASK_DEPTH);
        await assert.rejects(
            create({ type: ObjectType.TASK, id: PARENT }),
            (error: unknown) =>
                error instanceof ConnectError &&
                error.code === Code.FailedPrecondition &&
                error.rawMessage.includes(String(MAX_TASK_DEPTH)),
        );
        assert.deepEqual(writes, []);
    });
});
