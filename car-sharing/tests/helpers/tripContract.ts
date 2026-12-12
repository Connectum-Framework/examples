import { Code, ConnectError } from "@connectrpc/connect";
import { ViolationsSchema } from "#gen/buf/validate/validate_pb.ts";

export const access = {
    owner: "user-42",
    other: "user-43",
    vehicleId: "v-001",
    missingTrip: "trip-absent",
    missingVehicle: "ghost",
} as const;

export const failures = {
    anonymous: ["StartTrip without a token", Code.Unauthenticated, "Missing credentials"],
    invalid: ["StartTrip with an invalid token", Code.Unauthenticated, "Authentication failed"],
    empty: ["StartTrip without a vehicle ID", Code.InvalidArgument, "vehicle_id: value is required [required]"],
    vehicle: ["StartTrip with an unknown vehicle", Code.NotFound, 'No vehicle with id "{id}".'],
    forbidden: ["RecordTrip as Trips", Code.PermissionDenied, "Access denied"],
    foreign: ["GetTrip for another rider", Code.NotFound, 'Trip "{id}" not found.'],
    missing: ["GetTrip for an unknown trip", Code.NotFound, 'Trip "{id}" not found.'],
} as const;

type Failure = keyof typeof failures;

export function errorTable(): string {
    const rows = Object.entries(failures).map(
        ([name, [condition, code, message]]) =>
            `| ${condition} | ${Code[code]} | \`${message}\` | ${name === "empty" ? "buf.validate.Violations (vehicle_id, required)" : "None"} |`,
    );
    return ["| Condition | Code | Public message | Details |", "| --- | --- | --- | --- |", ...rows].join("\n");
}

if (import.meta.main) console.log(errorTable());

// Keep the exception available to a debugger without printing its payload in test reports.
export class ContractMismatch extends Error {
    readonly #original: unknown;
    constructor(name: Failure, field: string, original: unknown) {
        super(`${name}: unexpected ${field}`);
        this.#original = original;
    }

    get original(): unknown {
        return this.#original;
    }
}

export async function expectFailure(name: Failure, call: Promise<unknown>, id = ""): Promise<void> {
    try {
        await call;
    } catch (error) {
        const [, code, message] = failures[name];
        if (!(error instanceof ConnectError) || error.code !== code) throw new ContractMismatch(name, "code", error);
        if (error.rawMessage !== message.replace("{id}", () => id)) throw new ContractMismatch(name, "message", error);
        if (error.details.length !== (name === "empty" ? 1 : 0)) throw new ContractMismatch(name, "details", error);
        if (name === "empty") {
            const violations = error.findDetails(ViolationsSchema).flatMap((detail) => detail.violations);
            const field = violations[0]?.field?.elements;
            if (violations.length !== 1 || field?.length !== 1 || field[0]?.fieldName !== "vehicle_id" || violations[0]?.ruleId !== "required") {
                throw new ContractMismatch(name, "violation", error);
            }
        }
        return;
    }
    throw new ContractMismatch(name, "success", undefined);
}
