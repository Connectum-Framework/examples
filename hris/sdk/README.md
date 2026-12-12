# TimeOff client experiment

Can a TypeScript consumer call `RequestLeave` without installing a generator
or checking out the server? Run from `hris/` with Node.js, npm and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm buf:generate
pnpm sdk:check
```

The check builds one FileDescriptorSet from the checked-out TimeOff contract
and its locked imports. Record the Git revision and the printed SHA-256 to
identify the input. The private package version is local to this experiment.
The check never publishes a package.

| Consumer | What it receives | What it builds |
| --- | --- | --- |
| Packed | Local npm tarball with ESM, declarations and a typed violation decoder | The [client](consumer/check.ts) and its [imports](consumer/packed.ts) |
| Direct | The same descriptor used to produce the tarball | Protobuf-ES bindings via Buf, a local copy of [the decoder](index.ts) and the same client |

Both projects install the same versions of TypeScript, Node types, Protobuf-ES
and Connect in temporary directories outside HRIS. Installation may require
registry access. The script checks the archive against an exact file list,
prints its compressed and unpacked sizes, then removes the generated files
and both projects on exit. Compare sizes with care. The descriptor includes
imports, and the archive excludes runtime peers.

Both consumers choose their own gRPC transport. Each submits one valid
request, one invalid duration and one unknown employee to the HRIS monolith.
The check expects one approval event, a typed `days` violation and a
`NotFound` error. A separate loopback fixture checks the call without
credentials. It returns `Unauthenticated` with metadata and a Directory
detail unknown to TimeOff. The decoder preserves the original `ConnectError`
and the client checks the raw detail bytes. The consumer then passes a
test-only `authorization` header for a second request. The fixture checks
that only this call carries the exact value and returns an approval. The
SDK contains no credential provider or test token. This fixture leaves
the HRIS authentication policy unchanged.

The package moves generation and decoder maintenance to the service owner.
Direct generation remains useful for consumers that already maintain a Buf
pipeline. Keep this experiment local until a consumer reviews that trade-off
and the service owner chooses a release and support policy.
