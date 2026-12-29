import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { eq, sql } from "drizzle-orm";
import { ObjectType } from "#gen/taskboard/v1/common_pb.ts";
import { ProjectService } from "#gen/taskboard/v1/project_service_pb.ts";
import { TaskService } from "#gen/taskboard/v1/task_service_pb.ts";
import { createDb, type Tx } from "../../src/db/client.ts";
import { organizations, projects, tasks } from "../../src/db/schema.ts";
import { createProjectService } from "../../src/services/projectService.ts";
import { createTaskService } from "../../src/services/taskService.ts";
import { createSpiceDb, createSpiceDbTransport, spiceDbConfigFromEnv } from "../../src/spicedb/client.ts";

const url = process.env.DATABASE_URL;
assert.ok(url);
const db = createDb(url);
const deleting = createDb(url);
after(async () => {
    await Promise.all([db.$client.end(), deleting.$client.end()]);
});
const spicedb = createSpiceDb(createSpiceDbTransport(spiceDbConfigFromEnv()));
const transport = createRouterTransport((router) => {
    for (const service of [createProjectService({ db: deleting, spicedb }), createTaskService({ db, spicedb })]) {
        service.register(router, { wrapHandlers: (_descriptor, handlers) => handlers as never });
    }
});
const projectClient = createClient(ProjectService, transport);
const taskClient = createClient(TaskService, transport);

async function fixture() {
    const organization = { type: ObjectType.ORGANIZATION, id: randomUUID() };
    await db.insert(organizations).values({ id: organization.id, name: "Lock test" });
    const { project } = await projectClient.createProject({ organization, name: "Project" });
    assert.ok(project);
    const root = { type: ObjectType.PROJECT, id: project.id };
    const { task } = await taskClient.createTask({ parent: root, title: "Parent" });
    assert.ok(task);
    const parent = { type: ObjectType.TASK, id: task.id };
    assert.equal((await links(task.id)).length, 2);
    return { organization, root, parent };
}

function links(resourceId: string, resourceType = "task") {
    return spicedb.readRelationships({ resourceType, resourceId });
}

// Wait for an observed lock dependency, regardless of how quickly either RPC starts.
async function waitForWaiter(tx: Tx) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        const rows = await tx.execute(sql`
            SELECT pid FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `);
        if (rows.length > 0) return;
        await setTimeout(10);
    }
    assert.fail("Postgres never observed the competing transaction waiting");
}

it("project deletion wins against a concurrent child insert without a deadlock", async (t) => {
    const { root, parent, organization } = await fixture();
    const transaction = deleting.transaction.bind(deleting);
    const child = Promise.withResolvers<Code | undefined>();
    t.after(() => {
        deleting.transaction = transaction;
    });
    // Pause DeleteProject at its first lock. Re-taking it in the handler is reentrant.
    deleting.transaction = (work) =>
        transaction(async (tx) => {
            await tx.select().from(projects).where(eq(projects.id, root.id)).for("update");
            child.resolve(
                taskClient.createTask({ parent, title: "Child" }).then(
                    () => undefined,
                    (error: unknown) => ConnectError.from(error).code,
                ),
            );
            await waitForWaiter(tx);
            return work(tx);
        });
    await projectClient.deleteProject({ project: root });
    const code = await child.promise;
    const rows = await db.select().from(tasks).where(eq(tasks.projectId, root.id));
    const remaining = await db.select().from(projects).where(eq(projects.id, root.id));
    const parentLinks = await links(parent.id);
    const projectLinks = await links(root.id, "project");
    t.diagnostic(
        JSON.stringify({
            code,
            tasks: rows.length,
            projects: remaining.length,
            parentLinks: parentLinks.length,
            projectLinks: projectLinks.length,
        }),
    );
    assert.equal(code, Code.NotFound);
    assert.deepEqual(rows, []);
    assert.deepEqual(remaining, []);
    assert.deepEqual(parentLinks, []);
    assert.deepEqual(projectLinks, []);
    assert.deepEqual(
        await spicedb.readRelationships({ resourceType: "task", subjectType: "task", subjectId: parent.id }),
        [],
    );
    await db.delete(organizations).where(eq(organizations.id, organization.id));
});

it("a failed project deletion rolls back before the waiting child is created", async (t) => {
    const { root, parent, organization } = await fixture();
    const transaction = deleting.transaction.bind(deleting);
    const child = Promise.withResolvers<Awaited<ReturnType<typeof taskClient.createTask>>>();
    deleting.transaction = (work) =>
        transaction(async (tx) => {
            await work(tx);
            child.resolve(taskClient.createTask({ parent, title: "Child" }));
            await waitForWaiter(tx);
            throw new ConnectError("rollback", Code.Aborted);
        });
    try {
        await assert.rejects(projectClient.deleteProject({ project: root }), { code: Code.Aborted });
    } finally {
        deleting.transaction = transaction;
    }
    const { task } = await child.promise;
    assert.ok(task);
    const rows = await db.select().from(tasks).where(eq(tasks.projectId, root.id));
    assert.deepEqual(rows.map((row) => row.id).sort(), [parent.id, task.id].sort());
    assert.equal((await links(root.id, "project")).length, 1);
    assert.equal((await links(parent.id)).length, 2);
    assert.deepEqual((await links(task.id)).map((link) => link.subject.id).sort(), [parent.id, organization.id].sort());
    t.diagnostic("Rollback preserved project and parent links, child committed with both links");
    await projectClient.deleteProject({ project: root });
    assert.deepEqual(await links(task.id), []);
    await db.delete(organizations).where(eq(organizations.id, organization.id));
});

it("subtree deletion waits for a new descendant and cleans its relationships", async (t) => {
    const { root, parent, organization } = await fixture();
    const { task: branch } = await taskClient.createTask({ parent, title: "Branch" });
    assert.ok(branch);
    const transaction = db.transaction.bind(db);
    t.after(() => {
        db.transaction = transaction;
    });
    const removed = Promise.withResolvers<Awaited<ReturnType<typeof taskClient.deleteTask>>>();
    // Let the real insert and SpiceDB write finish, but hold the commit until
    // DeleteTask takes its first snapshot and waits for the branch lock.
    db.transaction = (work) =>
        transaction(async (tx) => {
            const result = await work(tx);
            db.transaction = transaction;
            removed.resolve(taskClient.deleteTask({ task: parent }));
            await waitForWaiter(tx);
            return result;
        });
    const { task } = await taskClient.createTask({ parent: { type: ObjectType.TASK, id: branch.id }, title: "Leaf" });
    assert.ok(task);
    await removed.promise;
    assert.deepEqual(await db.select().from(tasks).where(eq(tasks.projectId, root.id)), []);
    for (const id of [parent.id, branch.id, task.id]) {
        assert.deepEqual(await links(id), []);
        assert.deepEqual(
            await spicedb.readRelationships({ resourceType: "task", subjectType: "task", subjectId: id }),
            [],
        );
    }
    assert.equal((await links(root.id, "project")).length, 1);
    await projectClient.deleteProject({ project: root });
    await db.delete(organizations).where(eq(organizations.id, organization.id));
});
