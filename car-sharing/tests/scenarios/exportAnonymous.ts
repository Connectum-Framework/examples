import { toJson } from "@bufbuild/protobuf";
import { StartTripRequestSchema } from "#gen/trips/v1/trips_pb.ts";
import { access, failures } from "../helpers/tripContract.ts";
import { startTripData } from "./startTripData.ts";

/** Export only the authored anonymous case. Credentials stay in the runner. */
export function anonymousTrip() {
    const { request, replay } = startTripData({ seed: 42, vehicleId: access.vehicleId });
    const [, code, message] = failures.anonymous;
    return { request: toJson(StartTripRequestSchema, request), expected: { code, message }, replay };
}

if (import.meta.main) console.log(JSON.stringify(anonymousTrip()));
