/**
 * E2E tests — MONOLITH mode, in-process, no cluster, no live Temporal.
 *
 * The whole car-sharing app runs in ONE process; every service is mounted
 * locally. StartTrip is no longer an inline `ctx.call` chain: it is a
 * synchronous availability PRE-CHECK followed by STARTING a durable Temporal
 * workflow. That reshapes what the server-only e2e can assert:
 *
 *  - The PRE-CHECK error paths still run WITHOUT a live Temporal, because they
 *    fail BEFORE the workflow is started: an unavailable vehicle →
 *    `Code.FailedPrecondition` (the trip handler's guard), an unknown vehicle →
 *    `Code.NotFound` (propagated from FleetService's `ctx.call`). A STUB
 *    Temporal client is injected so the success path can be asserted too — it
 *    records the `start` call instead of contacting a real server, proving the
 *    pre-check ran first and StartTrip returns `{ trip:{ id, status:STARTED },
 *    workflow_id }` with `workflow_id === trip.id`.
 *  - The gateway auth (Ory as the IdP): trips is a thin IdP CONSUMER.
 *    It validates an RS256 JWT (minted at the edge by Ory Oathkeeper from a Kratos
 *    session) against Oathkeeper's published JWKS. The dockerless suite does NOT
 *    run Ory; instead it simulates the mutator with a test RSA keypair + an
 *    in-process JWKS server (`generateRsaTestKeypair` / `startTestJwksServer` /
 *    `createTestJwtRS256` from `@connectum/auth/testing`) and exercises the SAME
 *    production validation branch (`createJwtAuthInterceptor({ jwksUri })` →
 *    `jose.createRemoteJWKSet`). A StartTrip/GetTrip with NO / an INVALID /
 *    wrong-issuer / wrong-audience / EXPIRED token is rejected as
 *    `Code.Unauthenticated` by the JWT interceptor (before any pre-check).
 *  - Service-to-service auth: fleet, billing and RecordTrip/EndTrip are
 *    `internal`. They accept only a service token (`x-internal-token`) signed by
 *    the calling service's own key and verified against that service's JWKS.
 *    The suite runs a real `trips` and `worker` signer, each with its own
 *    in-process JWKS endpoint, and asserts: a worker-signed call succeeds; no
 *    token, a token signed by a key the issuer never published, or an end
 *    user's JWT is UNAUTHENTICATED; a valid trips token on a worker-only method
 *    is PERMISSION_DENIED; and StartTrip's in-process pre-check (`ctx.call` to
 *    FleetService/GetVehicle) passes because the monolith signs it as trips.
 *
 * The happy-path billing side effects (openTab → addCharge → settle and
 * compensation) are now owned by the Temporal saga and are asserted in the
 * workflow test (orchestration order) and the activity test (real
 * tabCount/charge + idempotency) — NOT here, since they no longer run
 * synchronously inside StartTrip.
 *
 * Edge-protocol note: the dockerless suite talks DIRECT gRPC to trips (no
 * Oathkeeper hop, no Connect/HTTP1). The one runtime change, `allowHTTP1: true`,
 * is additive (trips still serves HTTP/2 gRPC) and so has no dedicated assertion
 * here; the Connect-over-HTTP/1.1 edge is validated only by the compose `ory`
 * flow (README), the project's config-only convention (like `k8s/`/`istio/`).
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { create } from "@bufbuild/protobuf";
import type { Client } from "@connectrpc/connect";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import type { TestJwksServer } from "@connectum/auth/testing";
import { createTestJwtRS256, generateRsaTestKeypair, startTestJwksServer } from "@connectum/auth/testing";
import type { Server } from "@connectum/core";
import { createServer } from "@connectum/core";
import { QueryNotRegisteredError, QueryRejectedError, WorkflowNotFoundError } from "@temporalio/client";
import { generateKeyPair, SignJWT } from "jose";
import { buildAuthInterceptors, JWT_AUDIENCE, JWT_ISSUER } from "#auth.ts";
import { BillingService, OpenTabRequestSchema, SettleRequestSchema } from "#gen/billing/v1/billing_pb.ts";
import { FleetService } from "#gen/fleet/v1/fleet_pb.ts";
import { serviceCatalog } from "#gen/catalog.gen.ts";
import { createFleetService } from "#services/fleetService.ts";
import { createTripService } from "#services/tripService.ts";
import { GetTripRequestSchema, RecordTripRequestSchema, StartTripRequestSchema, TripService } from "#gen/trips/v1/trips_pb.ts";
import { INTERNAL_AUDIENCE, INTERNAL_TOKEN_HEADER, InternalIdentity, internalIssuer } from "#internalAuth.ts";
import { buildServer } from "#server.ts";
import type { TripWorkflowClient, TripWorkflowHandle } from "#services/tripService.ts";
import { TEMPORAL_TASK_QUEUE } from "#temporal/config.ts";
import { resolveTopology } from "#topology.ts";
import { makeTestDb } from "../helpers/db.ts";
import type { InternalAuthFixture } from "../helpers/internalAuth.ts";
import { signedClient, startInternalAuth } from "../helpers/internalAuth.ts";

/** Issuer of the test-held service key used to probe the `exp` / `aud` checks. */
const CLAIMS_ISSUER = "claims-probe";

/** A recorded `start` call (workflow type + the workflow id used). */
interface StartCall {
    workflowType: string;
    workflowId: string;
    taskQueue: string;
    args: unknown[];
    memo: Record<string, unknown> | undefined;
}

/** What the handler asked the workflow client for while reading a status. */
interface ObservedReads {
    /** Workflow ids passed to `getHandle`, in call order. */
    readonly handleIds: string[];
    /** Query names passed to `handle.query`, in call order. */
    readonly queryNames: string[];
}

/** How a stub handle answers GetTrip: a live query result, or a closed describe(). */
interface StubHandleBehaviour {
    /** Status the live Query returns; if `undefined`, the Query throws. */
    readonly queryStatus?: string;
    /** Workflow status name returned by describe() when the Query is rejected. */
    readonly describeStatusName?: string;
    /**
     * When the Query throws (`queryStatus` undefined), what kind of failure:
     * `"closed"` (default) → a `QueryNotRegisteredError`, which the handler
     * treats as "run closed/gone" and falls back to describe(); `"transient"` →
     * a generic error, which the handler must surface as `Unavailable`.
     */
    readonly queryError?: "closed" | "transient" | "not-found" | "rejected";
    /**
     * Memo `describe()` reports. When absent, the stub answers with the memo the
     * workflow was started with (what a real Temporal server does), so a trip
     * started through StartTrip keeps its owner.
     */
    readonly memo?: Record<string, unknown>;
    /** When set, `describe()` itself fails: the workflow id is unknown to Temporal. */
    readonly describeError?: "not-found";
}

/**
 * Memo of a trip that belongs to the default test caller (`user-42`). The
 * owner key is part of what the stub reproduces from the real client: the
 * subject recorded when the workflow was started, read back by `describe()`.
 */
const OWNED_BY_USER_42: Record<string, unknown> = { owner: "user-42" };

/**
 * A stub Temporal client that records `start` calls and answers `getHandle`
 * queries from `handleBehaviour` — so both StartTrip AND GetTrip run with NO
 * live Temporal. The query/describe SHAPE the real client exposes is reproduced
 * so the handler's mapping (live Query → status, rejected Query → describe()
 * fallback) is validated at the RPC boundary.
 */
function makeStubWorkflowClient(starts: StartCall[], handleBehaviour: () => StubHandleBehaviour, observed: ObservedReads): TripWorkflowClient {
    return {
        async start(workflowType, options) {
            starts.push({ workflowType, workflowId: options.workflowId, taskQueue: options.taskQueue, args: [...options.args], memo: options.memo });
            return { workflowId: options.workflowId };
        },
        getHandle(workflowId): TripWorkflowHandle {
            observed.handleIds.push(workflowId);
            const behaviour = handleBehaviour();
            return {
                async query<Ret>(queryName: string): Promise<Ret> {
                    observed.queryNames.push(queryName);
                    if (behaviour.queryStatus === undefined) {
                        if (behaviour.queryError === "transient") {
                            // A generic/infra failure — NOT a closed-run signal.
                            throw new Error("temporal frontend unavailable");
                        }
                        if (behaviour.queryError === "not-found") {
                            throw new WorkflowNotFoundError("workflow execution not found", workflowId, undefined);
                        }
                        if (behaviour.queryError === "rejected") {
                            // The query was refused because the run is closed.
                            throw new QueryRejectedError(2);
                        }
                        // Closed/gone run: its query handler is not registered.
                        // (code 3 = INVALID_ARGUMENT; the handler keys off the type.)
                        throw new QueryNotRegisteredError("query handler not registered on a closed run", 3);
                    }
                    return behaviour.queryStatus as Ret;
                },
                async describe() {
                    if (behaviour.describeError === "not-found") {
                        throw new WorkflowNotFoundError("workflow execution not found", workflowId, undefined);
                    }
                    const started = starts.find((call) => call.workflowId === workflowId);
                    return { status: { name: behaviour.describeStatusName ?? "RUNNING" }, memo: behaviour.memo ?? started?.memo };
                },
            };
        },
    };
}

describe("E2E: car-sharing monolith (in-process gateway, no cluster, stub Temporal)", () => {
    let server: Server;
    let jwks: TestJwksServer;
    let internalAuth: InternalAuthFixture;
    // A third trusted service issuer whose private key the test holds, so it
    // can mint tokens with a chosen `exp` / `aud`; the real signers only ever
    // mint the correct claims.
    let claimsJwks: TestJwksServer;
    let mintServiceToken: (options: { audience?: string; ttl?: string }) => Promise<string>;
    let baseUrl: string;
    let trips: Client<typeof TripService>;
    let userToken: string;
    // The RSA signing key behind the published JWKS — used to mint every token
    // (valid and negative) so they share the JWKS `kid` and no refetch is needed.
    let mint: (options: { sub: string; name?: string; roles?: readonly string[]; issuer?: string; audience?: string; ttl?: string }) => Promise<string>;
    let db: Awaited<ReturnType<typeof makeTestDb>>;
    const starts: StartCall[] = [];
    // Mutated per GetTrip test to drive the stub handle's query/describe answers.
    let handleBehaviour: StubHandleBehaviour = { queryStatus: "STARTED" };
    const observed: ObservedReads = { handleIds: [], queryNames: [] };

    before(async () => {
        // Force monolith topology so fleet, trips and billing are all mounted
        // locally and ctx.call routes in-process. Generate a throwaway
        // RS256 keypair, publish its public JWK over an in-process JWKS server,
        // and point the gateway's JWT interceptor at it via `jwksUri` — the SAME
        // production validation branch (`createRemoteJWKSet`) Oathkeeper feeds in
        // compose. Inject a PGlite-backed Drizzle db so FleetService persists
        // without Docker, and a STUB Temporal client so StartTrip's success path
        // AND GetTrip run without a live Temporal.
        const topology = resolveTopology("*");
        db = await makeTestDb();
        const keypair = await generateRsaTestKeypair();
        // Bind the JWKS server BEFORE buildServer so the first key fetch succeeds.
        jwks = await startTestJwksServer(keypair.publicJwk);
        // Mint tokens shaped like the Oathkeeper `id_token` mutator output: RS256,
        // header `kid` equal to the published JWK's (otherwise JWKS key selection
        // fails before any claim is checked), and `name`/`roles` as TOP-LEVEL
        // claims because that is where the gateway's `claimsMapping` reads them.
        // Issuer/audience default to the gateway's expected values (JWT_ISSUER is
        // the single source of truth, shared with the Oathkeeper mutator and the
        // compose env); the negative tests override them one at a time.
        mint = ({ sub, name, roles, issuer = JWT_ISSUER, audience = JWT_AUDIENCE, ttl = "5m" }) =>
            createTestJwtRS256(
                keypair.privateKey,
                { sub, ...(name !== undefined ? { name } : {}), ...(roles !== undefined ? { roles } : {}) },
                { kid: keypair.kid, issuer, audience, expiresIn: ttl },
            );

        // Service identities: the monolith signs its own pre-check ctx.call as
        // trips, and trusts exactly the trips and worker JWKS endpoints.
        internalAuth = await startInternalAuth();
        const claimsKeypair = await generateRsaTestKeypair();
        claimsJwks = await startTestJwksServer(claimsKeypair.publicJwk);
        mintServiceToken = ({ audience = INTERNAL_AUDIENCE, ttl = "60s" }) =>
            createTestJwtRS256(claimsKeypair.privateKey, { roles: [InternalIdentity.worker] }, { kid: claimsKeypair.kid, issuer: CLAIMS_ISSUER, audience, expiresIn: ttl });

        server = buildServer({
            port: 0,
            topology,
            jwksUri: jwks.url,
            db,
            workflowClient: makeStubWorkflowClient(starts, () => handleBehaviour, observed),
            internalSigner: internalAuth.trips,
            internalIssuers: { ...internalAuth.issuers, [CLAIMS_ISSUER]: internalIssuer(claimsJwks.url) },
        });
        await server.start();
        baseUrl = `http://localhost:${server.address?.port ?? 0}`;

        userToken = await mint({ sub: "user-42", name: "Dana", roles: ["rider"] });
        trips = createClient(TripService, createGrpcTransport({ baseUrl }));
    });

    after(async () => {
        if (server.state === "running") await server.stop();
        await jwks.close();
        await internalAuth.close();
        await claimsJwks.close();
    });

    it("removes service credentials before JWT and internal handlers over local and gRPC transports", async () => {
        const seen: string[] = [];
        const probe = createServer({
            port: 0,
            allowHTTP1: false,
            catalog: serviceCatalog,
            services: [createFleetService(db), createTripService({ workflowClient: makeStubWorkflowClient([], () => handleBehaviour, observed), taskQueue: TEMPORAL_TASK_QUEUE })],
            outgoingInterceptors: [internalAuth.trips.interceptor],
            interceptors: [
                ...buildAuthInterceptors({ jwksUri: jwks.url, internalIssuers: internalAuth.issuers }),
                (next) => async (req) => {
                    assert.equal(req.header.has(INTERNAL_TOKEN_HEADER), false);
                    seen.push(req.method.name);
                    return next(req);
                },
            ],
        });
        await probe.start();
        try {
            const grpc = createGrpcTransport({ baseUrl: `http://localhost:${probe.address?.port}` });
            for (const [trip, fleet] of [
                [probe.localClient(TripService), probe.localClient(FleetService)],
                [createClient(TripService, grpc), createClient(FleetService, grpc)],
            ] as const) {
                const start = await trip.startTrip({ vehicleId: "v-001" }, { headers: { authorization: `Bearer ${userToken}`, [INTERNAL_TOKEN_HEADER]: "untrusted" } });
                assert.equal(start.trip?.status, "STARTED");
                assert.equal(start.workflowId, start.trip?.id);
                const result = await fleet.getVehicle({ id: "v-002" }, { headers: { [INTERNAL_TOKEN_HEADER]: await internalAuth.trips.sign() } });
                assert.equal(result.vehicle?.id, "v-002");
                await assert.rejects(fleet.getVehicle({ id: "v-003" }, { headers: { [INTERNAL_TOKEN_HEADER]: "untrusted" } }), { code: Code.Unauthenticated });
            }
            assert.deepEqual(seen, ["StartTrip", "GetVehicle", "GetVehicle", "StartTrip", "GetVehicle", "GetVehicle"]);
        } finally {
            await probe.stop();
        }
    });

    it("mounts all three services from the generated catalog (monolith)", () => {
        assert.equal(server.hasService(FleetService), true);
        assert.equal(server.hasService(TripService), true);
        assert.equal(server.hasService(BillingService), true);
    });

    it("StartTrip (authenticated): pre-checks fleet availability then STARTS the workflow", async (t) => {
        const reads = t.mock.method(db, "select");
        const signed = internalAuth.trips.signedMethods.length;
        // The pre-check is an in-process ctx.call to the INTERNAL
        // FleetService/GetVehicle. It only gets through because the monolith
        // signs it as trips via outgoingInterceptors — the in-process transport
        // is not trusted by itself — so this is also the internal-auth proof of
        // the local ctx.call path.
        const before = starts.length;

        const res = await trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), {
            headers: { Authorization: `Bearer ${userToken}` },
        });

        // The synchronous response carries the trip id, the STARTED status, and
        // the workflow id (== the trip id).
        assert.equal(res.trip?.status, "STARTED");
        assert.ok(res.trip?.id.startsWith("trip-"));
        assert.equal(res.workflowId, res.trip?.id);
        assert.equal(reads.mock.callCount(), 1);
        assert.deepEqual(internalAuth.trips.signedMethods.slice(signed), ["fleet.v1.FleetService/GetVehicle"]);

        // Exactly one workflow was started, of the right type, keyed by trip id.
        assert.equal(starts.length, before + 1);
        const started = starts[starts.length - 1];
        assert.equal(started?.workflowType, "TripWorkflow");
        assert.equal(started?.workflowId, res.trip?.id);
        // The saga must be queued where the worker polls and receive the trip's
        // inputs exactly as requested, or the worker would never run it / would
        // reserve the wrong vehicle.
        assert.equal(started?.taskQueue, TEMPORAL_TASK_QUEUE);
        assert.deepEqual(started?.args, [{ userId: "user-42", vehicleId: "v-001", tripId: res.trip?.id }]);
    });

    it("GetTrip (authenticated): returns the status the workflow Query reports, for the requested trip's workflow", async () => {
        // The README and proto document GetTrip as issuing a Workflow Query
        // (`getTripStatus`) against the running workflow, with a terminal status
        // from describe() only once the workflow has closed. So the answer must
        // come from the Query: describe() is rigged to report an outcome that
        // would map to a DIFFERENT status, which makes a handler that reads
        // describe() (or hard-codes a status) fail. Two different Query answers
        // and two trip ids prove the status and the workflow id are not constants.
        const headers = { Authorization: `Bearer ${userToken}` };
        observed.handleIds.length = 0;
        observed.queryNames.length = 0;

        handleBehaviour = { queryStatus: "ENDED", describeStatusName: "COMPLETED", memo: OWNED_BY_USER_42 };
        const ended = await trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-live" }), { headers });
        assert.equal(ended.trip?.id, "trip-live");
        assert.equal(ended.trip?.status, "ENDED");

        handleBehaviour = { queryStatus: "STARTED", describeStatusName: "FAILED", memo: OWNED_BY_USER_42 };
        const started = await trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-other" }), { headers });
        assert.equal(started.trip?.id, "trip-other");
        assert.equal(started.trip?.status, "STARTED");

        assert.deepEqual(observed.handleIds, ["trip-live", "trip-other"]);
        assert.deepEqual(observed.queryNames, ["getTripStatus", "getTripStatus"]);
    });

    it("GetTrip falls back to a terminal status via describe() when the workflow has CLOSED", async () => {
        // queryStatus undefined → the stub Query throws a QueryNotRegisteredError
        // (the run is closed/gone), which the handler treats as "fall back to
        // describe()": COMPLETED → SETTLED.
        handleBehaviour = { describeStatusName: "COMPLETED", memo: OWNED_BY_USER_42 };
        const settled = await trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-done" }), {
            headers: { Authorization: `Bearer ${userToken}` },
        });
        assert.equal(settled.trip?.status, "SETTLED");

        // A failed/cancelled closed run maps to CANCELLED.
        handleBehaviour = { describeStatusName: "FAILED", memo: OWNED_BY_USER_42 };
        const cancelled = await trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-failed" }), {
            headers: { Authorization: `Bearer ${userToken}` },
        });
        assert.equal(cancelled.trip?.status, "CANCELLED");
    });

    // The README documents the closed-run fallback as SETTLED for a saga that
    // completed and CANCELLED for one that unwound. A closed run that did not
    // complete (failed, terminated, timed out, cancelled) must never be reported
    // as SETTLED, since that would tell a rider a charge was settled when it was not.
    for (const closedWithoutSuccess of ["FAILED", "TERMINATED", "TIMED_OUT", "CANCELLED"]) {
        it(`GetTrip reports CANCELLED for a closed run that ended ${closedWithoutSuccess}`, async () => {
            handleBehaviour = { describeStatusName: closedWithoutSuccess, memo: OWNED_BY_USER_42 };
            const res = await trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-closed" }), {
                headers: { Authorization: `Bearer ${userToken}` },
            });
            assert.equal(res.trip?.id, "trip-closed");
            assert.equal(res.trip?.status, "CANCELLED");
        });
    }

    // A missing workflow and a rejected query both mean "the run is closed or
    // gone", the same situation as an unregistered query handler, so the terminal
    // status still comes from describe().
    for (const queryError of ["not-found", "rejected"] as const) {
        it(`GetTrip falls back to describe() when the live query fails with a ${queryError} signal`, async () => {
            handleBehaviour = { queryError, describeStatusName: "COMPLETED", memo: OWNED_BY_USER_42 };
            const res = await trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-closed" }), {
                headers: { Authorization: `Bearer ${userToken}` },
            });
            assert.equal(res.trip?.status, "SETTLED");
        });
    }

    it("GetTrip surfaces Unavailable (NOT a terminal status) when the live Query fails transiently", async () => {
        // Regression for the blanket catch that mapped ANY query error to a
        // terminal status: a transient/infra failure must surface as Unavailable,
        // never be silently reported as a SETTLED/CANCELLED trip.
        handleBehaviour = { queryError: "transient", memo: OWNED_BY_USER_42 };
        await assert.rejects(
            trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-flaky" }), {
                headers: { Authorization: `Bearer ${userToken}` },
            }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unavailable,
        );
    });

    it("gateway auth: GetTrip with NO token is rejected as Unauthenticated", async () => {
        await assert.rejects(
            trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-live" })),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
    });

    // The trip belongs to the authenticated caller: the request carries no user
    // id at all, so the owner can only come from the verified token's subject.
    describe("trip ownership follows the authenticated caller", () => {
        it("StartTrip records the token subject as the owner; two callers get two owners", async () => {
            const tokenA = await mint({ sub: "user-A", roles: ["rider"] });
            const tokenB = await mint({ sub: "user-B", roles: ["rider"] });

            const resA = await trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), { headers: { Authorization: `Bearer ${tokenA}` } });
            const resB = await trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), { headers: { Authorization: `Bearer ${tokenB}` } });

            const startA = starts.find((call) => call.workflowId === resA.trip?.id);
            const startB = starts.find((call) => call.workflowId === resB.trip?.id);
            assert.deepEqual(startA?.args, [{ userId: "user-A", vehicleId: "v-001", tripId: resA.trip?.id }]);
            assert.deepEqual(startB?.args, [{ userId: "user-B", vehicleId: "v-001", tripId: resB.trip?.id }]);
            // The owner is also stored with the workflow, so GetTrip can check it
            // later without any state in this process.
            assert.deepEqual(startA?.memo, { owner: "user-A" });
            assert.deepEqual(startB?.memo, { owner: "user-B" });
        });

        it("GetTrip: the owner reads the trip, another caller gets NotFound", async () => {
            const tokenA = await mint({ sub: "user-A", roles: ["rider"] });
            const tokenB = await mint({ sub: "user-B", roles: ["rider"] });
            const started = await trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), { headers: { Authorization: `Bearer ${tokenA}` } });
            const tripId = started.trip?.id ?? "";
            handleBehaviour = { queryStatus: "STARTED" };

            const own = await trips.getTrip(create(GetTripRequestSchema, { tripId }), { headers: { Authorization: `Bearer ${tokenA}` } });
            assert.equal(own.trip?.id, tripId);
            assert.equal(own.trip?.status, "STARTED");

            // NotFound, not PermissionDenied: the answer must not confirm that
            // the identifier exists.
            await assert.rejects(
                trips.getTrip(create(GetTripRequestSchema, { tripId }), { headers: { Authorization: `Bearer ${tokenB}` } }),
                (err: unknown) => err instanceof ConnectError && err.code === Code.NotFound,
            );
        });

        it("GetTrip answers a foreign trip and an unknown trip identically (NotFound, same message)", async () => {
            const tokenA = await mint({ sub: "user-A", roles: ["rider"] });
            const tokenB = await mint({ sub: "user-B", roles: ["rider"] });
            const started = await trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), { headers: { Authorization: `Bearer ${tokenA}` } });
            handleBehaviour = { queryStatus: "STARTED" };
            const foreign = await trips
                .getTrip(create(GetTripRequestSchema, { tripId: started.trip?.id ?? "" }), { headers: { Authorization: `Bearer ${tokenB}` } })
                .catch((err: unknown) => err);

            handleBehaviour = { describeError: "not-found" };
            const unknown = await trips
                .getTrip(create(GetTripRequestSchema, { tripId: "trip-no-such" }), { headers: { Authorization: `Bearer ${tokenB}` } })
                .catch((err: unknown) => err);

            assert.ok(foreign instanceof ConnectError && unknown instanceof ConnectError);
            assert.equal(foreign.code, Code.NotFound);
            assert.equal(unknown.code, Code.NotFound);
            assert.equal(foreign.rawMessage, unknown.rawMessage.replace("trip-no-such", started.trip?.id ?? ""));
        });

        it("GetTrip of a trip with no recorded owner is NotFound for everyone", async () => {
            handleBehaviour = { queryStatus: "STARTED", memo: {} };
            await assert.rejects(
                trips.getTrip(create(GetTripRequestSchema, { tripId: "trip-ownerless" }), { headers: { Authorization: `Bearer ${userToken}` } }),
                (err: unknown) => err instanceof ConnectError && err.code === Code.NotFound,
            );
        });

        it("StartTrip with a token whose subject is empty is Unauthenticated and starts nothing", async () => {
            const before = starts.length;
            const emptySubject = await mint({ sub: "", roles: ["rider"] });
            await assert.rejects(
                trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), { headers: { Authorization: `Bearer ${emptySubject}` } }),
                (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
            );
            assert.equal(starts.length, before);
        });
    });

    it("StartTrip with an UNAVAILABLE vehicle is FailedPrecondition BEFORE the workflow starts", async () => {
        const before = starts.length;
        await assert.rejects(
            // v-003 is maintenance in the seed.
            trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-003" }), {
                headers: { Authorization: `Bearer ${userToken}` },
            }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.FailedPrecondition,
        );
        // The pre-check fired before the workflow start — no workflow started.
        assert.equal(starts.length, before);
    });

    it("StartTrip with an UNKNOWN vehicle surfaces Code.NotFound BEFORE the workflow starts", async (t) => {
        const reads = t.mock.method(db, "select");
        const signed = internalAuth.trips.signedMethods.length;
        // The fleet's NotFound travels back through TripService's pre-check
        // ctx.call and out to the external gRPC client.
        const before = starts.length;
        await assert.rejects(
            trips.startTrip(create(StartTripRequestSchema, { vehicleId: "ghost" }), {
                headers: { Authorization: `Bearer ${userToken}` },
            }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.NotFound,
        );
        assert.equal(starts.length, before);
        assert.equal(reads.mock.callCount(), 1);
        assert.deepEqual(internalAuth.trips.signedMethods.slice(signed), ["fleet.v1.FleetService/GetVehicle"]);
    });

    it("gateway auth: StartTrip with NO token is rejected as Unauthenticated", async (t) => {
        const reads = t.mock.method(db, "select");
        const signed = internalAuth.trips.signedMethods.length;
        const before = starts.length;
        await assert.rejects(
            trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" })),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
        // No handler ran, so no workflow started.
        assert.equal(starts.length, before);
        assert.equal(internalAuth.trips.signedMethods.length, signed);
        assert.equal(reads.mock.callCount(), 0);
    });

    it("gateway auth: StartTrip with an INVALID token is rejected as Unauthenticated", async () => {
        const before = starts.length;
        await assert.rejects(
            trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), {
                headers: { Authorization: "Bearer not.a.jwt" },
            }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
        assert.equal(starts.length, before);
    });

    // Trust-boundary negatives (contract conformance): a SIGNATURE-VALID
    // token (same RSA key + kid, so it passes JWKS key selection) is still
    // rejected when its `iss`/`aud`/`exp` don't match what the gateway requires.
    // These prove the issuer/audience/expiry CLAIM checks, not just the signature
    // — the "INVALID token" case above only exercises parse/signature failure.
    it("gateway auth: StartTrip with a WRONG ISSUER token is rejected as Unauthenticated", async () => {
        const before = starts.length;
        const wrongIssuer = await mint({ sub: "user-42", name: "Dana", issuer: "http://evil-idp.example/" });
        await assert.rejects(
            trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), {
                headers: { Authorization: `Bearer ${wrongIssuer}` },
            }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
        assert.equal(starts.length, before);
    });

    it("gateway auth: StartTrip with a WRONG AUDIENCE token is rejected as Unauthenticated", async () => {
        const before = starts.length;
        const wrongAudience = await mint({ sub: "user-42", name: "Dana", audience: "some-other-api" });
        await assert.rejects(
            trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), {
                headers: { Authorization: `Bearer ${wrongAudience}` },
            }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
        assert.equal(starts.length, before);
    });

    it("gateway auth: StartTrip with an EXPIRED token is rejected as Unauthenticated", async () => {
        const before = starts.length;
        // ttl in the past → `exp` already elapsed at verification time.
        const expired = await mint({ sub: "user-42", name: "Dana", ttl: "-1m" });
        await assert.rejects(
            trips.startTrip(create(StartTripRequestSchema, { vehicleId: "v-001" }), {
                headers: { Authorization: `Bearer ${expired}` },
            }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
        assert.equal(starts.length, before);
    });

    it("internal auth: a worker-signed call to worker-only methods succeeds", async () => {
        const billing = signedClient(BillingService, baseUrl, internalAuth.worker);
        const opened = await billing.openTab(create(OpenTabRequestSchema, { tripId: "trip-internal-ok" }));
        assert.equal(opened.tab?.open, true);

        const tripsAsWorker = signedClient(TripService, baseUrl, internalAuth.worker);
        const recorded = await tripsAsWorker.recordTrip(create(RecordTripRequestSchema, { userId: "user-42", vehicleId: "v-001", tripId: "trip-internal-ok" }));
        assert.equal(recorded.trip?.status, "STARTED");
    });

    it("internal auth: a call with NO x-internal-token is Unauthenticated", async () => {
        const billing = createClient(BillingService, createGrpcTransport({ baseUrl }));
        await assert.rejects(
            billing.settle(create(SettleRequestSchema, { tripId: "trip-internal-ok" })),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
        await assert.rejects(
            trips.recordTrip(create(RecordTripRequestSchema, { userId: "user-42", vehicleId: "v-001", tripId: "trip-anon" })),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
    });

    it("internal auth: an in-process localClient call carries no token and is Unauthenticated", async () => {
        // In-process dispatch runs the same server chain; being local is not
        // proof of trust, so an unsigned local call is rejected like a remote one.
        const fleet = server.localClient(FleetService);
        await assert.rejects(fleet.getVehicle({ id: "v-002" }), (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated);
    });

    it("internal auth: a token claiming the worker issuer but signed with an unpublished key is Unauthenticated", async () => {
        // Same issuer, audience, roles AND kid as the real worker — only the key
        // differs — so the rejection can come solely from the signature check
        // against the worker's published JWKS.
        const { privateKey } = await generateKeyPair("RS256");
        const forged = await new SignJWT({ roles: [InternalIdentity.worker] })
            .setProtectedHeader({ alg: "RS256", kid: internalAuth.worker.kid, typ: "JWT" })
            .setIssuer(InternalIdentity.worker)
            .setSubject(InternalIdentity.worker)
            .setAudience(INTERNAL_AUDIENCE)
            .setIssuedAt()
            .setExpirationTime("60s")
            .sign(privateKey);
        const billing = createClient(BillingService, createGrpcTransport({ baseUrl }));
        await assert.rejects(
            billing.settle(create(SettleRequestSchema, { tripId: "trip-internal-ok" }), { headers: { [INTERNAL_TOKEN_HEADER]: forged } }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
    });

    it("internal auth: a token claiming roles its issuer does not have is PermissionDenied", async () => {
        // A trusted issuer that is NOT the worker signs a valid token asserting
        // `roles: ["worker"]`. The token authenticates (its key is trusted), but
        // the role is taken from the verified issuer, not from the claim, so a
        // worker-only method stays closed. If roles were read from the token,
        // any trusted service key could impersonate the worker this way.
        const billing = createClient(BillingService, createGrpcTransport({ baseUrl }));
        await assert.rejects(
            billing.openTab(create(OpenTabRequestSchema, { tripId: "trip-claims" }), { headers: { [INTERNAL_TOKEN_HEADER]: await mintServiceToken({}) } }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.PermissionDenied,
        );
    });

    it("internal auth: a trusted issuer's token authenticates, but the same token EXPIRED or for another AUDIENCE is Unauthenticated", async () => {
        const billing = createClient(BillingService, createGrpcTransport({ baseUrl }));
        const openTabWith = (token: string) => billing.openTab(create(OpenTabRequestSchema, { tripId: "trip-claims" }), { headers: { [INTERNAL_TOKEN_HEADER]: token } });

        // Control: with correct claims this key IS authenticated — the call gets
        // past authentication and stops at authorization (the test issuer is not
        // the worker) — so the two Unauthenticated results below can only come
        // from the `exp` and `aud` checks.
        await assert.rejects(openTabWith(await mintServiceToken({})), (err: unknown) => err instanceof ConnectError && err.code === Code.PermissionDenied);

        await assert.rejects(openTabWith(await mintServiceToken({ ttl: "-1m" })), (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated);
        await assert.rejects(
            openTabWith(await mintServiceToken({ audience: "car-sharing-trips" })),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
    });

    it("internal auth: an end user's valid JWT does not open an internal method (Unauthenticated)", async () => {
        await assert.rejects(
            trips.recordTrip(create(RecordTripRequestSchema, { userId: "user-42", vehicleId: "v-001", tripId: "trip-user" }), {
                headers: { Authorization: `Bearer ${userToken}` },
            }),
            (err: unknown) => err instanceof ConnectError && err.code === Code.Unauthenticated,
        );
    });

    it("internal auth: a valid trips token on a worker-only method is PermissionDenied", async () => {
        // Authentic token, wrong service: proto `requires { roles: ["worker"] }`
        // keeps the edge-facing trips process away from billing and the ledger.
        const billingAsTrips = signedClient(BillingService, baseUrl, internalAuth.trips);
        await assert.rejects(
            billingAsTrips.settle(create(SettleRequestSchema, { tripId: "trip-internal-ok" })),
            (err: unknown) => err instanceof ConnectError && err.code === Code.PermissionDenied,
        );
        const tripsAsTrips = signedClient(TripService, baseUrl, internalAuth.trips);
        await assert.rejects(
            tripsAsTrips.recordTrip(create(RecordTripRequestSchema, { userId: "user-42", vehicleId: "v-001", tripId: "trip-wrong-role" })),
            (err: unknown) => err instanceof ConnectError && err.code === Code.PermissionDenied,
        );
    });

    it("a role hosting TripService refuses to build without the trips signer", () => {
        // Without it every StartTrip pre-check would fail as Unauthenticated at
        // runtime; failing at construction names the missing wiring instead.
        assert.throws(() => buildServer({ port: 0, topology: resolveTopology("*"), internalIssuers: internalAuth.issuers, workflowClient: null }), /internalSigner/);
    });
});
