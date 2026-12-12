import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

test("the StartTrip schema exposes the vehicle ID constraint alongside bearer authentication", () => {
    const template = parse(readFileSync(new URL("../../buf.gen.openapi.yaml", import.meta.url), "utf8"));
    const features = template.plugins[0].opt.find((option: string) => option.startsWith("features="));
    const enabled = features?.slice("features=".length).split(";");
    assert.ok(enabled?.includes("connectrpc"));
    assert.ok(enabled?.includes("protovalidate"));

    const spec = parse(readFileSync(new URL("../../openapi/trips/v1/trips.openapi.yaml", import.meta.url), "utf8"));
    const operation = spec.paths["/trips.v1.TripService/StartTrip"].post;
    assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
    assert.equal(spec.components.securitySchemes.bearerAuth.scheme, "bearer");
    assert.equal(operation.requestBody.content["application/json"].schema.$ref, "#/components/schemas/trips.v1.StartTripRequest");
    const request = spec.components.schemas["trips.v1.StartTripRequest"];
    assert.deepEqual(request.required, ["vehicleId"]);
    assert.equal(request.properties.vehicleId.minLength, 1);
});
