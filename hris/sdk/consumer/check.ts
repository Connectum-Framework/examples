import assert from "node:assert/strict";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { decodeTimeOffError, TimeOffService } from "./api.js";

function client(baseUrl: string) {
    return createClient(TimeOffService, createGrpcTransport({ baseUrl, defaultTimeoutMs: 5000 }));
}

async function failure(call: Promise<unknown>, code: Code) {
    try {
        await call;
    } catch (error) {
        assert.ok(error instanceof ConnectError);
        const decoded = decodeTimeOffError(error);
        assert.equal(decoded.error, error);
        assert.equal(decoded.error.code, code);
        return decoded;
    }
    assert.fail(`Expected ${Code[code]}`);
}

const timeOff = client(process.argv[2]);
const approved = await timeOff.requestLeave({ employeeId: "e-001", days: 1 });
assert.ok(approved.leaveRequest);
assert.match(approved.leaveRequest.id, /^lr-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
assert.deepEqual(approved, {
    $typeName: "timeoff.v1.RequestLeaveResponse",
    leaveRequest: { $typeName: "timeoff.v1.LeaveRequest", id: approved.leaveRequest.id, status: "APPROVED" },
});

const invalid = await failure(timeOff.requestLeave({ employeeId: "e-001", days: 0 }), Code.InvalidArgument);
assert.equal(invalid.error.details.length, 1);
assert.deepEqual(
    invalid.violations.map((v) => ({ path: v.field?.elements.map((e) => e.fieldName), rule: v.ruleId })),
    [{ path: ["days"], rule: "int32.gte" }],
);

const missing = await failure(timeOff.requestLeave({ employeeId: "ghost", days: 1 }), Code.NotFound);
assert.equal(missing.error.rawMessage, 'No employee with id "ghost".');
assert.deepEqual(missing.violations, []);

// The fixture sends a detail from a service absent from the TimeOff descriptor.
const policy = client(process.argv[3]);
const denied = await failure(policy.requestLeave({ employeeId: "e-001", days: 1 }), Code.Unauthenticated);
assert.deepEqual(denied.violations, []);
assert.equal(denied.error.rawMessage, "Missing credentials");
assert.equal(denied.error.metadata.get("x-policy-id"), "leave");
assert.equal(denied.error.details.length, 1);
const detail = denied.error.details[0];
assert.ok("type" in detail);
assert.equal(detail.type, "directory.v1.GetEmployeeRequest");
assert.deepEqual([...detail.value], [10, 2, 120, 121]);

const authorized = await policy.requestLeave({ employeeId: "e-001", days: 1 }, { headers: { authorization: "Bearer consumer-fixture" } });
assert.deepEqual(authorized, {
    $typeName: "timeoff.v1.RequestLeaveResponse",
    leaveRequest: { $typeName: "timeoff.v1.LeaveRequest", id: "lr-fixture", status: "APPROVED" },
});
