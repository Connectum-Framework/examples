# Connectum and Cap’n Proto RPC on one port

One process serves a Connectum 1.3.0 Greeter and a native Cap’n Proto Calculator.
The listener accepts Connect over HTTP/1.1 and h2c, gRPC, gRPC-Web and unpacked
Cap’n Proto RPC. No external proxy or C++ server is required. The C++ program
is the unmodified [Calculator client](https://github.com/capnproto/capnproto/tree/v1.1.0/c%2B%2B/samples).

## Run with Docker Compose

Run from this directory. The build downloads and checksum-verifies the schema
and client, generates both sets of bindings, and runs the network tests.
The host port defaults to 8080. Set `export PORT=18080` to change it.

```sh
docker compose up --build --wait
curl -fsS -H 'Content-Type: application/json' -d '{"name":"Ada"}' \
  "http://127.0.0.1:${PORT:-8080}/greeter.v1.GreeterService/SayHello"
docker compose exec -T server ./gen/client 127.0.0.1:8080
bash test.sh
docker compose down
```

Expect `{"message":"Hello, Ada!"}` and five `PASS` lines including pipelining
and a callback into the client. The container always uses port 8080.
The smoke test needs Bash, jq and curl with HTTP/2 support on the host. It checks
both HTTP versions, empty-name errors, gRPC, gRPC-Web and the C++ client.

## Run locally with Node.js or Bun

Use Linux with Node.js 26, pnpm 12, Bash, curl, sha256sum, g++, the Cap’n Proto
compiler and matching static C++ libraries (tested with 1.1.0). Run the build
steps once before choosing a runtime.

```sh
pnpm install --frozen-lockfile
pnpm generate
pnpm typecheck
pnpm test
pnpm test:bun
```

Start the default listener with `node main.ts` or `bun main.ts`. To separate
services, run these commands in different terminals.

```sh
PORT=5001 PROTOCOLS=connect,grpc,grpc-web node main.ts
PORT=7000 PROTOCOLS=capnp bun main.ts
```

Use `./gen/client 127.0.0.1:7000` for the second service. An empty, repeated
or unknown protocol fails at startup. The example owns `PROTOCOLS`. It does
not change the meaning of `createServer({ protocols })`.

## How routing works

[server.ts](server.ts) reads four bytes, restores them to the stream and chooses
a handler. HTTP/1.1 GET and POST and the HTTP/2 preface go to separate ephemeral
Connectum listeners on loopback. Each request is checked again on shared HTTP/2
sessions. A disabled RPC protocol receives HTTP 415 if the HTTP listener exists.
An unavailable connection route closes the socket.

[capnp.ts](capnp.ts) reads the segment table directly from the accepted socket.
Each connection has its own Calculator. The adapter limits frames to 64 segments
and 1 MiB including the header. The Greeter also limits incoming messages to
1 MiB. The native adapter writes the bootstrap pointer explicitly and keeps
callback references until disconnect with `capnp-es@0.0.17`.

## Limits

Use trusted local clients only. The prefix is ambiguous, and this lab does
not authenticate clients or support TLS or packed streams. The host binding
defaults to loopback. Compose also makes the service reachable on its private
container network. Long-lived sessions can retain references. Shutdown closes
active sockets. The HTTP listener wrapper depends on Connectum internals.

The [original experiment](https://github.com/Connectum-Framework/connectum/pull/737)
covers the same routing model. The adapter is example code, outside the
published framework API.
