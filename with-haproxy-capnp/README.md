# Sharing one HAProxy port between Connectum and Cap’n Proto RPC

HAProxy routes each TCP connection to one of two independent services. The [Greeter](../getting-started/) handles Connect and gRPC calls. The [calculator](https://github.com/capnproto/capnproto/tree/v1.1.0/c%2B%2B/samples) handles native Cap’n Proto RPC. By default, Docker publishes only `127.0.0.1:8080` on the host.

## Start the services

Use Docker Compose with support for `docker compose up --wait` and `healthcheck.start_interval`. The build requires network access. Run the commands from this directory. If port 8080 is busy, run `export PORT=18080` first.

```sh
docker compose up --build --wait
curl -fsS -H 'Content-Type: application/json' -d '{"name":"Ada"}' \
  "http://127.0.0.1:${PORT:-8080}/greeter.v1.GreeterService/SayHello"
docker compose exec -T gateway client 127.0.0.1:8080
```

The Greeter returns `{"message":"Hello, Ada!"}`. The calculator client prints five `PASS` lines, including checks for promise pipelining and a callback. It runs inside the gateway container, so it always uses port 8080 regardless of the host `PORT` setting.

## How HAProxy selects a service

| Connection prefix | Route in [haproxy.cfg](haproxy.cfg) |
|---|---|
| Cleartext HTTP/2 preface | Forward the connection to `greeter:5000` over h2c |
| HTTP/1.1 GET or POST | Convert the request to HTTP/2 for the Greeter |
| Four zero bytes | Forward the stream to `calculator:7000` |
| TLS | Terminate TLS and route by ALPN. `h2` and `http/1.1` select the Greeter. `lab-capnp` selects the calculator |

At startup, [start.sh](start.sh) generates a self-signed localhost certificate valid for one day. Restart the gateway to renew it. A wrapper on port 8083 inside the gateway accepts plaintext from the C++ client, opens a TLS connection to port 8080, verifies the certificate, and advertises the experimental ALPN identifier `lab-capnp`. The wrapper handles TLS on behalf of the client.

```sh
docker compose exec -T gateway client 127.0.0.1:8083
docker compose logs gateway
```

## Run the checks and stop the services

[test.sh](test.sh) requires Bash, curl with HTTP/2 support, jq, and the [Buf CLI](https://buf.build/docs/cli/). It checks Greeter responses and the error for an empty name, invokes gRPC using reflection, and runs the calculator client directly, through the shared port, and through the TLS wrapper.

```sh
bash test.sh
docker compose down
```

## Limitations

This example is for local testing. In [Cap’n Proto stream framing](https://capnproto.org/encoding.html#serialization-over-a-stream), four leading zero bytes indicate a single segment. Other streams can start with the same bytes. The routing rule does not support a multi-segment first message or packed encoding. HAProxy waits up to two seconds for a recognizable prefix and rejects unknown prefixes.

Keep this port off public networks. The example accepts plaintext alongside TLS, requires no authentication, and sets no explicit incoming message size limit on the Greeter. For external clients, use separate listeners with mandatory TLS and configure service limits. The calculator runs in its own process, so this example requires no Cap’n Proto support in Connectum core.
