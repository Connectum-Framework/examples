import { createHash } from "node:crypto";
import { clearField, create, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { createValidator } from "@bufbuild/protovalidate";
import { SEED_VEHICLES } from "#db/seed.ts";
import { StartTripRequestSchema as schema } from "#gen/trips/v1/trips_pb.ts";

const validator = createValidator();
const fingerprint = createHash("sha256").update(toBinary(FileDescriptorProtoSchema, schema.file.proto)).digest("hex");
const available = SEED_VEHICLES.filter((row) => row.available).map((row) => row.id);

type StartTripInput = {
    seed: number;
    vehicleId?: string;
    availableIds?: readonly string[];
    omitVehicleId?: boolean;
};

/** Pick from the scenario's known fleet. Never replace a pinned vehicle with another candidate. */
export function startTripData(input: StartTripInput) {
    const { seed, availableIds = available } = input;
    if (!Number.isSafeInteger(seed)) throw new Error("StartTrip requires a safe integer seed");
    const replay = { generator: "start-trip/v1", seed, schema: fingerprint, field: `${schema.typeName}.vehicle_id` };
    const failure = (reason: string) => new Error(`${reason} ${JSON.stringify(replay)}`);
    let candidates = availableIds;
    if ("vehicleId" in input) {
        if (!input.vehicleId || !availableIds.includes(input.vehicleId)) throw failure("Missing vehicle fixture");
        candidates = [input.vehicleId];
    }
    const offset = createHash("sha256").update(String(seed)).digest().readUInt32BE();
    for (let i = 0; i < candidates.length; i++) {
        const vehicleId = candidates[(offset + i) % candidates.length];
        const request = create(schema, { vehicleId });
        const result = validator.validate(schema, request);
        if (result.kind === "error") throw failure("Cannot evaluate constraints");
        if (result.kind === "invalid") {
            if ("vehicleId" in input) throw failure("Pinned vehicle violates constraints");
            continue;
        }
        if (input.omitVehicleId) {
            clearField(request, schema.field.vehicleId);
            const check = validator.validate(schema, request);
            const violation = check.kind === "invalid" && check.violations.length === 1 ? check.violations[0] : undefined;
            if (violation?.ruleId !== "required" || violation.field.length !== 1 || violation.field[0] !== schema.field.vehicleId) {
                throw failure("Cannot isolate required violation");
            }
        }
        return { request, replay };
    }
    throw failure("Exhausted available vehicle fixtures");
}
