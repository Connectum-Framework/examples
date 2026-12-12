import type { ConnectError } from "@connectrpc/connect";
import { ViolationsSchema } from "./gen/buf/validate/validate_pb.js";

export { RequestLeaveRequestSchema, RequestLeaveResponseSchema, TimeOffService } from "./gen/timeoff/v1/timeoff_pb.js";

/** Leave the transport error intact, even when only some details are known. */
export function decodeTimeOffError(error: ConnectError) {
    return { error, violations: error.findDetails(ViolationsSchema).flatMap((detail) => detail.violations) };
}
