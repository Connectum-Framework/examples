/**
 * The public client always uses gRPC. Trips calls Fleet either in process
 * or on a separate server. Both paths use the production signing chain.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { requireAuthContext } from "@connectum/auth";
import type { TestJwksServer } from "@connectum/auth/testing";
import { createTestJwtRS256, generateRsaTestKeypair, startTestJwksServer } from "@connectum/auth/testing";
import { WorkflowNotFoundError } from "@temporalio/client";
import { JWT_AUDIENCE, JWT_ISSUER } from "#auth.ts";
import { FleetService } from "#gen/fleet/v1/fleet_pb.ts";
import { TripService } from "#gen/trips/v1/trips_pb.ts";
import { buildServer } from "#server.ts";
import type { TripWorkflowClient } from "#services/tripService.ts";
import { tripCount } from "#services/tripService.ts";
import { TEMPORAL_TASK_QUEUE } from "#temporal/config.ts";
import { resolveTopology, TYPE_NAMES } from "#topology.ts";
import { makeTestDb } from "../helpers/db.ts";
import type { InternalAuthFixture } from "../helpers/internalAuth.ts";
import { signedClient, startInternalAuth } from "../helpers/internalAuth.ts";
import { access, ContractMismatch, errorTable, expectFailure } from "../helpers/tripContract.ts";
import { startTripData } from "../scenarios/startTripData.ts";

function observeWorkflows() {
    const starts: { caller: string; workflow: string; options: Parameters<TripWorkflowClient["start"]>[1] }[] = [];
    const queries: { caller: string; workflowId: string; queryName: string }[] = [];
    const client: TripWorkflowClient = {
        async start(workflow, options) {
            starts.push({ caller: requireAuthContext().subject, workflow, options: structuredClone(options) });
            return { workflowId: options.workflowId };
        },
        getHandle(workflowId) {
            return {
                async describe() {
                    const start = starts.find(({ options }) => options.workflowId === workflowId);
                    if (!start) throw new WorkflowNotFoundError("workflow execution not found", workflowId, undefined);
                    return { status: { name: "RUNNING" }, memo: structuredClone(start.options.memo) };
                },
                async query<Ret>(queryName: string) {
                    queries.push({ caller: requireAuthContext().subject, workflowId, queryName });
                    return "STARTED" as Ret;
                },
            };
        },
    };
    return { client, starts, queries };
}

type FleetRead = { subject: string; roles: readonly string[] };

function checkStarted(response: unknown, id: string) {
    const trip = { $typeName: "trips.v1.Trip", id, status: "STARTED" };
    assert.deepEqual(response, { $typeName: "trips.v1.StartTripResponse", trip, workflowId: id }, "complete StartTrip response");
    return trip;
}

function checkFleet(reads: FleetRead[], signatures: readonly string[], count: number) {
    assert.deepEqual(
        reads,
        Array.from({ length: count }, () => ({ subject: "trips", roles: ["trips"] })),
        "Fleet caller identity and read count",
    );
    assert.deepEqual(
        signatures,
        Array.from({ length: count }, () => "fleet.v1.FleetService/GetVehicle"),
        "one signature per Fleet call",
    );
}

describe("Trip access across service boundaries", () => {
    let db: Awaited<ReturnType<typeof makeTestDb>>;
    let userJwks: TestJwksServer;
    let internalAuth: InternalAuthFixture;
    let owner: { headers: { Authorization: string } };
    let other: typeof owner;

    before(async () => {
        internalAuth = await startInternalAuth();
        const keypair = await generateRsaTestKeypair();
        userJwks = await startTestJwksServer(keypair.publicJwk);
        async function rider(sub: string) {
            const token = await createTestJwtRS256(
                keypair.privateKey,
                { sub, roles: ["rider"] },
                { kid: keypair.kid, issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: "5m" },
            );
            return { headers: { Authorization: `Bearer ${token}` } };
        }
        owner = await rider(access.owner);
        other = await rider(access.other);
        db = await makeTestDb();
    });

    after(async () => {
        await userJwks?.close();
        await internalAuth?.close();
    });

    for (const mode of ["local", "remote"] as const) {
        it(`only the owner can read the started trip with ${mode} Fleet`, async (t) => {
            const common = { port: 0, db, jwksUri: userJwks.url, internalIssuers: internalAuth.issuers };
            const split = mode === "remote";
            if (split) {
                const fleet = buildServer({ ...common, topology: resolveTopology(TYPE_NAMES.fleet) });
                await fleet.start();
                const saved = process.env.FLEET_ADDR;
                t.after(async () => {
                    if (saved === undefined) delete process.env.FLEET_ADDR;
                    else process.env.FLEET_ADDR = saved;
                    await fleet.stop();
                });
                process.env.FLEET_ADDR = `http://localhost:${fleet.address?.port}`;
                assert.equal(fleet.hasService(FleetService), true);
                assert.equal(fleet.hasService(TripService), false);
            }

            const { client, starts, queries } = observeWorkflows();
            const forwardedCredentials: boolean[] = [];
            const server = buildServer({
                ...common,
                topology: resolveTopology(split ? TYPE_NAMES.trips : "*"),
                workflowClient: client,
                internalSigner: {
                    ...internalAuth.trips,
                    interceptor: (next) =>
                        internalAuth.trips.interceptor((request) => {
                            forwardedCredentials.push(request.header.has("authorization"));
                            return next(request);
                        }),
                },
            });
            await server.start();
            t.after(async () => {
                await server.stop();
            });
            assert.equal(server.hasService(TripService), true);
            assert.equal(server.hasService(FleetService), !split);
            const baseUrl = `http://localhost:${server.address?.port}`;
            const trips = createClient(TripService, createGrpcTransport({ baseUrl }));
            const reads: FleetRead[] = [];
            t.mock.method(
                db,
                "select",
                new Proxy(db.select, {
                    apply(target, receiver, args) {
                        const { subject, roles } = requireAuthContext();
                        reads.push({ subject, roles: [...roles] });
                        return Reflect.apply(target, receiver, args);
                    },
                }),
            );
            const ledger = tripCount();
            await expectFailure(
                "forbidden",
                signedClient(TripService, baseUrl, internalAuth.trips).recordTrip({
                    userId: access.owner,
                    vehicleId: access.vehicleId,
                    tripId: "forbidden",
                }),
            );
            assert.equal(tripCount(), ledger);
            const offset = internalAuth.trips.signedMethods.length;
            function fleetEffects(count: number) {
                checkFleet(reads, internalAuth.trips.signedMethods.slice(offset), count);
                assert.deepEqual(
                    forwardedCredentials,
                    Array.from({ length: count }, () => false),
                    "no rider credentials sent to Fleet",
                );
            }

            const input = { seed: 42, vehicleId: access.vehicleId };
            const { request } = startTripData(input);
            await expectFailure("anonymous", trips.startTrip(request));
            await expectFailure("invalid", trips.startTrip(request, { headers: { Authorization: "Bearer malformed" } }));
            await expectFailure("empty", trips.startTrip(startTripData({ ...input, omitVehicleId: true }).request, owner));
            fleetEffects(0);
            assert.equal(starts.length, 0);

            await expectFailure("vehicle", trips.startTrip({ vehicleId: access.missingVehicle }, owner), access.missingVehicle);
            fleetEffects(1);
            assert.equal(starts.length, 0);

            const started = await trips.startTrip(request, owner);
            const id = started.trip?.id;
            assert.ok(id && id !== access.missingTrip);
            const trip = checkStarted(started, id);
            const expectedStart = (caller: string, vehicleId: string, tripId: string) => ({
                caller,
                workflow: "TripWorkflow",
                options: {
                    taskQueue: TEMPORAL_TASK_QUEUE,
                    workflowId: tripId,
                    memo: { owner: caller },
                    args: [{ userId: caller, vehicleId, tripId }],
                },
            });
            const expectedStarts = [expectedStart(access.owner, access.vehicleId, id)];
            assert.deepEqual(starts, expectedStarts);
            fleetEffects(2);

            const readOwn = async () => {
                const response = await trips.getTrip({ tripId: id }, owner);
                assert.deepEqual(response, { $typeName: "trips.v1.GetTripResponse", trip });
            };
            const readForeign = () => expectFailure("foreign", trips.getTrip({ tripId: id }, other), id);
            await readOwn();
            await readForeign();
            await expectFailure("missing", trips.getTrip({ tripId: access.missingTrip }, other), access.missingTrip);
            const query = { caller: access.owner, workflowId: id, queryName: "getTripStatus" };
            assert.deepEqual(queries, [query]);
            await Promise.all([readOwn(), readForeign()]);
            assert.deepEqual(queries, [query, query]);
            assert.deepEqual(starts, expectedStarts);
            assert.equal(tripCount(), ledger);
            fleetEffects(2);

            // Both calls cross Fleet. Either workflow may start first.
            const riders = [
                { caller: access.owner, vehicleId: access.vehicleId, credentials: owner },
                { caller: access.other, vehicleId: "v-002", credentials: other },
            ];
            const ids = await Promise.all(
                riders.map(async ({ caller, vehicleId, credentials }) => {
                    const response = await trips.startTrip(startTripData({ ...input, vehicleId }).request, credentials);
                    const tripId = response.trip?.id;
                    assert.ok(tripId);
                    checkStarted(response, tripId);
                    return { tripId, expected: expectedStart(caller, vehicleId, tripId) };
                }),
            );
            assert.equal(new Set([id, ...ids.map(({ tripId }) => tripId)]).size, 3);
            assert.equal(starts.length, 3);
            for (const { tripId, expected } of ids) {
                assert.deepEqual(starts.find(({ options }) => options.workflowId === tripId), expected);
            }
            fleetEffects(4);
            assert.equal(tripCount(), ledger);
        });
    }
});

it("publishes the tested failure matrix", () => {
    const guide = readFileSync(new URL("../../TRIP_SCENARIOS.md", import.meta.url), "utf8");
    assert.equal(
        guide
            .split("\n")
            .filter((line) => line.startsWith("|"))
            .join("\n"),
        errorTable(),
    );
});

it("rejects a missing workflow ID even when the trip is correct", () => {
    const trip = { $typeName: "trips.v1.Trip", id: "trip-1", status: "STARTED" };
    assert.throws(() => checkStarted({ $typeName: "trips.v1.StartTripResponse", trip }, trip.id), /complete StartTrip response/);
});

it("rejects a swapped subject and an unauthorized or repeated Fleet lookup", () => {
    const method = "fleet.v1.FleetService/GetVehicle";
    const read = { subject: "trips", roles: ["trips"] };
    assert.throws(() => checkFleet([read], [method], 0), /read count/);
    assert.throws(() => checkFleet([{ ...read, subject: access.other }], [method], 1), /Fleet caller identity/);
    assert.throws(() => checkFleet([read, read], [method, method], 1), /read count/);
});

it("rejects disclosed data, equal wrong codes and unexpected details without logging the original payload", async () => {
    await assert.rejects(expectFailure("foreign", Promise.resolve({ trip: {} }), "x"), /unexpected success/);
    for (const name of ["foreign", "missing"] as const) {
        const denied = new ConnectError('Trip "x" not found.', Code.PermissionDenied);
        await assert.rejects(expectFailure(name, Promise.reject(denied), "x"), /unexpected code/);
    }
    const error = new ConnectError('Trip "x" not found.', Code.NotFound);
    error.details.push({ type: "private.Owner", value: new Uint8Array() });
    await assert.rejects(
        expectFailure("foreign", Promise.reject(error), "x"),
        (e: unknown) => e instanceof ContractMismatch && e.original === error && e.message === "foreign: unexpected details" && !JSON.stringify(e).includes("private.Owner"),
    );
});
