/**
 * The order of statements in CreateTask and DeleteTask, and the depth limit of CreateTask.
 *
 * The depth limit: a task directly under a project is level 1, level 5 is the deepest allowed,
 * and a sixth level is refused with FAILED_PRECONDITION before anything is written to Postgres
 * or SpiceDB. The fake database answers the ancestor count with a number the test sets, so these
 * tests pin what the handler does with the count (accept, refuse, write nothing). That the SQL
 * counts the right chain is shown by runbook `17-task-depth` against real Postgres.
 *
 * Both handlers lock the project first. DeleteTask locks the whole subtree for
 * update until its size stabilizes before deleting it. A fake database cannot
 * prove a Postgres lock, only that the handler asks for it in that order. That the locks conflict
 * and serialize the handlers is shown on live Postgres by `tests/integration/taskLocks.test.ts`.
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
import { projects } from "../../src/db/schema.ts";
import { createTaskService, MAX_TASK_DEPTH } from "../../src/services/taskService.ts";
import type { RelationshipChange, RelationshipQuery, SpiceDb } from "../../src/spicedb/client.ts";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const PARENT = "33333333-3333-4333-8333-333333333333";

/** A Db whose parent lookup finds a row, whose ancestor count is `ancestors`, and that records every step. */
function fakeDb(ancestors: number, writes: string[], parentGone = false): Db {
    const parentRow = [{ organizationId: ORG, projectId: PROJECT }];
    const tx = {
        select: () => ({
            from: (table: unknown) => ({
                where: () => ({
                    for: async (mode: string) => {
                        writes.push(`lock ${table === projects ? "project" : "task"} for ${mode}`);
                        return parentGone ? [] : [{ id: PARENT }];
                    },
                }),
            }),
        }),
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

function clientFor(ancestors: number, parentGone = false) {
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
    const definition = createTaskService({ db: fakeDb(ancestors, writes, parentGone), spicedb });
    const transport = createRouterTransport((router) => {
        definition.register(router, { wrapHandlers: (_descriptor, handlers) => handlers as never });
    });
    const client = createClient(TaskService, transport);
    const create = (parent: { type: ObjectType; id: string }) =>
        withAuthContext(createMockAuthContext({ subject: "alice" }), () => client.createTask({ parent, title: "t" }));
    return { create, writes };
}

describe("TaskService.createTask depth limit and parent lock", () => {
    it("allows five levels", () => {
        assert.equal(MAX_TASK_DEPTH, 5);
    });

    it("accepts a task directly under a project (level 1) without counting ancestors", async () => {
        const { create, writes } = clientFor(Number.NaN);
        await create({ type: ObjectType.PROJECT, id: PROJECT });
        assert.deepEqual(writes, ["lock project for key share", "insert task", "spicedb write 2"]);
    });

    it("accepts level 5: the parent is a level-4 task, four tasks in its chain", async () => {
        const { create, writes } = clientFor(MAX_TASK_DEPTH - 1);
        await create({ type: ObjectType.TASK, id: PARENT });
        assert.deepEqual(writes, [
            "lock project for key share",
            "lock task for key share",
            "insert task",
            "spicedb write 2",
        ]);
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

    it("answers NOT_FOUND and writes nothing when the parent is gone by the time the lock is taken", async () => {
        const { create, writes } = clientFor(Number.NaN, true);
        await assert.rejects(
            create({ type: ObjectType.PROJECT, id: PROJECT }),
            (error: unknown) => error instanceof ConnectError && error.code === Code.NotFound,
        );
        assert.deepEqual(writes, ["lock project for key share"]);
    });
});

/**
 * The literal SQL of a drizzle statement: table and parameter placeholders are dropped, the
 * text around them is enough to name the statement.
 */
function statementText(query: unknown): string {
    const text: string[] = [];
    const visit = (chunk: unknown): void => {
        if (typeof chunk === "string") {
            text.push(chunk);
        } else if (Array.isArray(chunk)) {
            for (const item of chunk) {
                visit(item);
            }
        } else if (chunk !== null && typeof chunk === "object" && "value" in chunk) {
            const value = (chunk as { value: unknown }).value;
            if (typeof value === "string") {
                text.push(value);
            } else if (Array.isArray(value)) {
                visit(value);
            }
        }
    };
    visit((query as { queryChunks?: unknown }).queryChunks);
    return text.join(" ");
}

/** A new descendant appears during the first lock pass. */
function deleteDb(statements: string[]): Db {
    const tx = {
        execute: async (query: unknown) => {
            const text = statementText(query);
            statements.push(text);
            if (text.includes("FOR KEY SHARE")) return [{ id: PROJECT }];
            if (text.includes("FOR UPDATE") && statements.length === 2) return [{ id: PARENT }];
            return [{ id: PARENT }, { id: "child" }];
        },
    };
    return { transaction: async (work: (tx: unknown) => Promise<unknown>) => work(tx) } as unknown as Db;
}

describe("TaskService.deleteTask", () => {
    it("locks the whole subtree for update, then deletes it, then cleans the returned ids", async () => {
        const statements: string[] = [];
        const removed: RelationshipQuery[] = [];
        const unused = async (): Promise<never> => {
            throw new Error("deleteTask must not call this operation");
        };
        const spicedb: SpiceDb = {
            check: unused,
            checkBulk: unused,
            lookupResources: unused,
            readRelationships: unused,
            writeRelationships: unused,
            async deleteRelationships(query) {
                removed.push(query);
            },
        };
        const definition = createTaskService({ db: deleteDb(statements), spicedb });
        const transport = createRouterTransport((router) => {
            definition.register(router, { wrapHandlers: (_descriptor, handlers) => handlers as never });
        });
        const client = createClient(TaskService, transport);

        await withAuthContext(createMockAuthContext({ subject: "alice" }), () =>
            client.deleteTask({ task: { type: ObjectType.TASK, id: PARENT } }),
        );

        assert.equal(statements.length, 5);
        assert.match(statements[0], /FOR KEY SHARE/);
        for (const statement of statements.slice(1, 4)) {
            assert.match(statement, /ORDER BY subtree.depth, t.id FOR UPDATE OF t/);
            assert.doesNotMatch(statement, /DELETE/);
        }
        assert.match(statements[4], /DELETE FROM/);
        assert.match(statements[4], /RETURNING id/);
        assert.deepEqual(
            removed.map((query) => [query.resourceType, query.resourceId]),
            [
                ["task", PARENT],
                ["task", "child"],
            ],
        );
    });
});
