/** Run against a disposable JetStream instance. The example uses its own stream and topic. */
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import { NatsAdapter } from "@connectum/events-nats";
import { buildPublisherBus, buildReactorBuses } from "#events/eventBus.ts";
import { TripCompletedSchema, TripEventHandlers } from "#gen/trips/v1/trip_events_pb.ts";

const original = { NATS_URL: process.env.NATS_URL, EVENT_DRAIN_ABORT_GRACE_MS: process.env.EVENT_DRAIN_ABORT_GRACE_MS };
afterEach(() => {
    for (const [name, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
});

it("drains an accepted delivery once before the reactor disconnects from JetStream", { timeout: 45_000 }, async () => {
    const url = process.env.NATS_TEST_URL;
    assert.ok(url, "NATS_TEST_URL must identify a disposable JetStream server");
    process.env.NATS_URL = url;
    process.env.EVENT_DRAIN_ABORT_GRACE_MS = "0";
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const acknowledgements: string[] = [];
    const [reactor] = buildReactorBuses({
        reactors: [
            {
                key: "audit",
                route(events) {
                    events.service(TripEventHandlers, {
                        async onTripCompleted(event, ctx) {
                            entered.resolve(event.tripId);
                            await release.promise;
                            await ctx.ack();
                            acknowledgements.push(event.tripId);
                        },
                    });
                },
            },
        ],
    });
    assert.ok(reactor);
    const publisher = buildPublisherBus();
    try {
        await reactor.start();
        await publisher.start();
        await publisher.publish(TripCompletedSchema, create(TripCompletedSchema, { tripId: "accepted" }));
        assert.equal(await entered.promise, "accepted");
        const stopping = reactor.stop();
        release.resolve();
        await stopping;
        assert.deepEqual(acknowledgements, ["accepted"]);
    } finally {
        release.resolve();
        await Promise.all([reactor.stop(), publisher.stop()]);
    }
});

it("disconnects from JetStream when an unresponsive reactor exhausts its grace after cancellation", { timeout: 45_000 }, async (t) => {
    const url = process.env.NATS_TEST_URL;
    assert.ok(url, "NATS_TEST_URL must identify a disposable JetStream server");
    const grace = 50;
    process.env.EVENT_DRAIN_ABORT_GRACE_MS = String(grace);
    const adapter = NatsAdapter({ servers: url, stream: "car-sharing" });
    const disconnect = adapter.disconnect.bind(adapter);
    const disconnecting = Promise.withResolvers<number>();
    const close = t.mock.method(adapter, "disconnect", async () => {
        disconnecting.resolve(Date.now());
        // Only the drain budget uses the test clock. Let the driver close on real time.
        t.mock.timers.reset();
        await disconnect();
    });
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    t.signal.addEventListener("abort", () => release.resolve(), { once: true });
    const [reactor] = buildReactorBuses({
        adapter,
        reactors: [
            {
                key: "audit",
                route(events) {
                    events.service(TripEventHandlers, {
                        async onTripCompleted(event, ctx) {
                            assert.equal(event.tripId, "blocked");
                            entered.resolve(ctx.signal);
                            await release.promise;
                            finished.resolve();
                        },
                    });
                },
            },
        ],
    });
    assert.ok(reactor);
    const publisher = buildPublisherBus({ adapter: NatsAdapter({ servers: url, stream: "car-sharing" }) });
    try {
        await reactor.start();
        await publisher.start();
        await publisher.publish(TripCompletedSchema, create(TripCompletedSchema, { tripId: "blocked" }));
        const signal = await entered.promise;
        t.diagnostic("JetStream delivered the event");
        const cancelled = Promise.withResolvers<number>();
        signal.addEventListener("abort", () => cancelled.resolve(Date.now()), { once: true });
        t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
        const stopping = reactor.stop();
        assert.equal(signal.aborted, false);
        t.mock.timers.tick(30_000);
        const abortedAt = await cancelled.promise;
        t.diagnostic("The handler observed drain cancellation");
        assert.equal(signal.reason, "Drain timeout exceeded");
        t.mock.timers.tick(grace - 1);
        await setImmediate();
        assert.equal(close.mock.callCount(), 0);
        t.mock.timers.tick(1);
        assert.equal(await disconnecting.promise, abortedAt + grace);
        t.diagnostic("The native disconnect started at the grace boundary");
        release.resolve();
        await finished.promise;
        await stopping;
    } finally {
        release.resolve();
        t.mock.timers.reset();
        await Promise.all([reactor.stop(), publisher.stop()]);
    }
});
