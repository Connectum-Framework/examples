/** Run against a disposable JetStream instance. The example uses its own stream and topic. */
import assert from "node:assert/strict";
import { it } from "node:test";
import { create } from "@bufbuild/protobuf";
import { buildPublisherBus, buildReactorBuses } from "#events/eventBus.ts";
import { TripCompletedSchema, TripEventHandlers } from "#gen/trips/v1/trip_events_pb.ts";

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
