# Replaying StartTrip inputs

Run these commands from `car-sharing` after installing dependencies.

```sh
pnpm buf:generate
node --test tests/unit/scenario-data.test.ts
```

The [trip scenarios](../../TRIP_SCENARIOS.md) define the actors, outcomes and effects. The typed fixture uses the generated request descriptor and the available vehicles from [the seed data](../../src/db/seed.ts). A test with its own fleet can pass an ordered `availableIds` array.

```ts
const chosen = startTripData({ seed: 42 });
const pinned = startTripData({ seed: 42, vehicleId: "v-001" });
const omitted = startTripData({ seed: 42, vehicleId: "v-001", omitVehicleId: true });
```

Keep the same ordered fleet, pinned values and omission choice to replay a case. `replay` records the seed, generator version, field path and SHA-256 of the serialized proto file descriptor. Bump the generator version when changing how candidates are selected.

The seed chooses the starting position. The fixture tries each candidate at most once and checks it with Protovalidate. A pinned ID must exist in the supplied fleet and pass validation on its own. If the fleet runs out, the validator cannot evaluate a rule or the requested violation cannot be isolated, generation stops before the RPC. Diagnostics omit candidate values. The fixture cannot invent external identifiers or solve arbitrary CEL constraints.

The omission case clears only `vehicle_id` after checking the baseline. This implicit string field reads back as an empty string. The fixture requires exactly one `required` violation on that field. The [service tests](../e2e/split.test.ts) check the public response and effects independently.

## Reading one case in runn

The TypeScript fixture keeps descriptor references type-checked. A handwritten runbook can consume plain JSON without importing TypeScript. With runn on your PATH, try the anonymous StartTrip case.

```sh
node tests/scenarios/exportAnonymous.ts > node_modules/anonymous-trip.json
runn run tests/scenarios/readFixture.yml
```

The exporter writes protobuf JSON, the expected gRPC status and message from the [scenario table](../helpers/tripContract.ts), and replay metadata to stdout. The file under `node_modules` is disposable. The runbook checks the variable names, values and types offline. It sends no requests. In a live runbook, keep the target, authentication and RPC steps under author control. Use `vars.trip.request.vehicleId` for the request and `vars.trip.expected` for assertions. Observing calls to Fleet and workflow starts still requires the application tests.
