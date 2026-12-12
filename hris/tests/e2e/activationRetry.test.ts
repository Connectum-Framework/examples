import assert from "node:assert/strict";
import { it } from "node:test";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { buildOnboardedPublisherBus } from "#broadcast/buses.ts";
import { employees } from "#db/schema.ts";
import { buildEventBus } from "#eventBus.ts";
import { DirectoryService } from "#gen/directory/v1/directory_pb.ts";
import { EmployeeOnboardedSchema } from "#gen/onboarding/v1/onboarding_events_pb.ts";
import { buildServer } from "#server.ts";
import { resolveTopology } from "#topology.ts";
import { makeTestDb } from "../helpers/db.ts";
import { recordingAdapter } from "../helpers/recordingAdapter.ts";

// An absent observer cannot establish silence, even when the expected count is zero.
function checkPublications(observed: readonly string[] | undefined, expected: readonly string[]) {
    if (observed === undefined) return "inconclusive";
    assert.equal(observed.length, expected.length, `expected ${expected.length} publication(s), observed ${observed.length}`);
    assert.deepEqual(observed, expected);
    return "verified";
}

it("replaying ActivateEmployee after a lost response preserves the committed business state", async (t) => {
    const db = await makeTestDb();
    const topology = resolveTopology("*");
    const published: string[] = [];
    const eventBus = buildEventBus({ localTypeNames: topology.localTypeNames, adapter: recordingAdapter(published) });
    const server = buildServer({ port: 0, topology, eventBus, db, workflowClient: null });
    await server.start();
    t.after(() => server.stop());
    assert.ok(server.address);

    const request = { id: "e-005" };
    const target = {
        id: request.id,
        name: "Margaret Hamilton",
        department: "Engineering",
        email: "margaret@example.com",
        title: "Senior Engineer",
        managerId: "e-002",
        status: "active",
    };
    const expected = {
        $typeName: "directory.v1.ActivateEmployeeResponse",
        employee: { $typeName: "directory.v1.Employee", ...target },
    };

    async function snapshot() {
        const rows = await db.select().from(employees).orderBy(employees.id);
        const row = rows.find((row) => row.id === request.id);
        assert.ok(row);
        const { updatedAt, ...employee } = row;
        return { employee, updatedAt, others: rows.filter((row) => row.id !== request.id) };
    }

    const initial = await snapshot();
    assert.deepEqual(initial.employee, { ...target, status: "onboarding" });

    const loss = new ConnectError("activation response discarded after commit", Code.Unavailable);
    let dropNext = true;
    const directory = createClient(
        DirectoryService,
        createGrpcTransport({
            baseUrl: `http://localhost:${server.address.port}`,
            interceptors: [
                (next) => async (req) => {
                    const response = await next(req);
                    assert.deepEqual(response.message, expected);
                    // The real handler succeeded. Drop the reply before the application sees it.
                    if (dropNext) {
                        dropNext = false;
                        throw loss;
                    }
                    return response;
                },
            ],
        }),
    );
    await assert.rejects(directory.activateEmployee(request), (error) => error === loss);
    const committed = await snapshot();
    assert.deepEqual(committed.employee, target);
    assert.deepEqual(committed.others, initial.others);
    assert.equal(checkPublications(published, []), "verified");

    assert.deepEqual(await directory.activateEmployee(request), expected);
    const replayed = await snapshot();
    assert.deepEqual(replayed.employee, committed.employee);
    assert.deepEqual(replayed.others, committed.others);
    assert.equal(checkPublications(published, []), "verified");
    t.diagnostic(`updatedAt after commit ${committed.updatedAt.toISOString()}, after replay ${replayed.updatedAt.toISOString()}`);

    await t.test("identical replies cannot hide duplicate announcements", async (control) => {
        const announcements: string[] = [];
        const publisher = buildOnboardedPublisherBus({ adapter: recordingAdapter(announcements) });
        await publisher.start();
        control.after(() => publisher.stop());

        // Inject a faulty caller that announces after every successful activation.
        async function activateAndAnnounce() {
            const reply = await directory.activateEmployee(request);
            await publisher.publish(EmployeeOnboardedSchema, { employeeId: request.id });
            return reply;
        }

        const once = ["onboarding.employee-onboarded"];
        const first = await activateAndAnnounce();
        assert.equal(checkPublications(announcements, once), "verified");
        const replay = await activateAndAnnounce();
        assert.deepEqual(replay, first);
        assert.throws(() => checkPublications(announcements, once), /expected 1 publication\(s\), observed 2/);
    });
});

it("missing publication evidence is inconclusive even for a silent method", () => {
    assert.equal(checkPublications(undefined, []), "inconclusive");
});
