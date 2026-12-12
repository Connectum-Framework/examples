# Trip access

Run `pnpm run buf:generate` and `node --test tests/e2e/split.test.ts` from this example.
The same rider starts a trip on the seeded vehicle `v-001` with Fleet in process and on a separate gRPC server.
Fleet must see the Trips identity. The caller's bearer token stays at the public boundary.
The trip starts in `STARTED` with a nonempty ID equal to the workflow ID.
Only the owner can read its status, including when another rider requests the same trip concurrently.
Two riders then start trips concurrently on `v-001` and `v-002`. Each workflow must carry its own rider and vehicle, regardless of which request finishes first.

The test observes Fleet reads in PGlite and records workflow starts, owner memos and status queries at the Temporal client boundary.
It does not run the worker or check later saga events. A rejected request must leave the ledger and workflow starts unchanged.

## Public errors

Run `node tests/helpers/tripContract.ts` to print this table. Replace `{id}` with the requested identifier.

| Condition | Code | Public message | Details |
| --- | --- | --- | --- |
| StartTrip without a token | Unauthenticated | `Missing credentials` | None |
| StartTrip with an invalid token | Unauthenticated | `Authentication failed` | None |
| StartTrip without a vehicle ID | InvalidArgument | `vehicle_id: value is required [required]` | buf.validate.Violations (vehicle_id, required) |
| StartTrip with an unknown vehicle | NotFound | `No vehicle with id "{id}".` | None |
| RecordTrip as Trips | PermissionDenied | `Access denied` | None |
| GetTrip for another rider | NotFound | `Trip "{id}" not found.` | None |
| GetTrip for an unknown trip | NotFound | `Trip "{id}" not found.` | None |
