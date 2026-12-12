import assert from "node:assert/strict";
import { it } from "node:test";
import { createValidator } from "@bufbuild/protovalidate";
import { StartTripRequestSchema } from "#gen/trips/v1/trips_pb.ts";
import { anonymousTrip } from "../scenarios/exportAnonymous.ts";
import { startTripData } from "../scenarios/startTripData.ts";

it("replays the same choice from a fleet and respects a pinned ID", () => {
    const availableIds = ["v-001", "v-002", "v-004"];
    const input = { seed: 42, availableIds };
    const data = startTripData(input);
    assert.deepEqual(startTripData(input), data);
    assert.ok(availableIds.includes(data.request.vehicleId));
    assert.equal(createValidator().validate(StartTripRequestSchema, data.request).kind, "valid");
    const other = availableIds.find((id) => id !== data.request.vehicleId);
    assert.equal(startTripData({ ...input, vehicleId: other }).request.vehicleId, other);
    assert.ok([1, 2, 3].some((seed) => startTripData({ seed, availableIds }).request.vehicleId !== data.request.vehicleId));
});

it("omits only the selected vehicle after validating the baseline", () => {
    const input = { seed: 42, vehicleId: "v-001" };
    const baseline = startTripData(input);
    const omitted = startTripData({ ...input, omitVehicleId: true });
    assert.deepEqual(omitted.request, { ...baseline.request, vehicleId: "" });
    const result = createValidator().validate(StartTripRequestSchema, omitted.request);
    assert.equal(result.kind, "invalid");
    assert.deepEqual(result.violations.map((v) => v.ruleId), ["required"]);
});

it("rejects unavailable bindings before mutation and reports only replay metadata", () => {
    assert.throws(() => startTripData({ seed: 42, vehicleId: "private-value", omitVehicleId: true }), (error: Error) => {
        assert.match(error.message, /Missing vehicle fixture/);
        assert.match(error.message, /start-trip\/v1/);
        assert.match(error.message, /"seed":42/);
        assert.match(error.message, /"schema":"[a-f0-9]{64}"/);
        assert.match(error.message, /trips\.v1\.StartTripRequest\.vehicle_id/);
        assert.doesNotMatch(error.message, /private-value/);
        return true;
    });
    assert.throws(() => startTripData({ seed: 1, vehicleId: undefined }), /Missing vehicle fixture/);
    assert.throws(() => startTripData({ seed: Number.NaN }), /seed/);
});

it("stops when no candidate satisfies the contract", () => {
    assert.throws(() => startTripData({ seed: 42, availableIds: [] }), /Exhausted/);
    assert.throws(() => startTripData({ seed: 42, availableIds: [""] }), /Exhausted/);
    assert.equal(startTripData({ seed: 42, availableIds: ["", "v-004"] }).request.vehicleId, "v-004");
});

it("exports only the anonymous request, its expected public error and replay metadata", () => {
    const data = anonymousTrip();
    assert.deepEqual(data, {
        request: { vehicleId: "v-001" },
        expected: { code: 16, message: "Missing credentials" },
        replay: startTripData({ seed: 42, vehicleId: "v-001" }).replay,
    });
});
