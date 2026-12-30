import assert from "node:assert/strict";
import { once } from "node:events";
import {
    constants,
    createServer,
    type IncomingHttpHeaders,
    type ServerHttp2Session,
    type ServerHttp2Stream,
} from "node:http2";
import { type TestContext, test } from "node:test";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { Http2SessionManager } from "@connectrpc/connect-node";
import { PermissionsService } from "#gen/vendor/authzed/api/v1/permission_service_pb.ts";
import { createSpiceDbTransport } from "../../src/spicedb/client.ts";

const REFUSED = constants.NGHTTP2_REFUSED_STREAM;
const options = { timeoutMs: 2000, headers: { "x-trace-id": "original" } };
const input = { relationshipFilter: { resourceType: "task" } };

function success(stream: ServerHttp2Stream) {
    stream.respond({ "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    // One uncompressed, empty protobuf response.
    stream.end(Buffer.alloc(5));
}

async function fixture(
    t: TestContext,
    handle: (stream: ServerHttp2Stream, attempt: number, headers: IncomingHttpHeaders) => void,
    refuseBeforeBody = false,
) {
    const server = createServer();
    const sessions: ServerHttp2Session[] = [];
    const requests: { headers: IncomingHttpHeaders; body: Buffer }[] = [];
    server.on("session", (session) => sessions.push(session));
    server.on("stream", (stream, headers) => {
        stream.on("error", (error: NodeJS.ErrnoException) => {
            assert.equal(error.code, "ERR_HTTP2_STREAM_ERROR");
        });
        if (refuseBeforeBody && sessions.length === 1) {
            stream.close(REFUSED);
            return;
        }
        const chunks: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", () => {
            requests.push({ headers, body: Buffer.concat(chunks) });
            handle(stream as ServerHttp2Stream, requests.length, headers);
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        for (const session of sessions) session.destroy();
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const transport = createSpiceDbTransport({
        endpoint: `http://127.0.0.1:${address.port}`,
        presharedKey: "test-key",
    });
    return { client: createClient(PermissionsService, transport), transport, sessions, requests, server };
}

test("a refused write executes once on a fresh connection with identical input and the remaining budget", async (t) => {
    let executed = 0;
    const request = structuredClone(input);
    const headers = { ...options.headers };
    const { client, sessions, requests } = await fixture(t, (stream, attempt) => {
        if (attempt === 1) {
            request.relationshipFilter.resourceType = "other";
            headers["x-trace-id"] = "changed";
            setTimeout(() => stream.close(REFUSED), 30);
            return;
        }
        executed++;
        success(stream);
    });
    const response = await client.deleteRelationships(request, { ...options, headers });
    assert.equal(response.$typeName, "authzed.api.v1.DeleteRelationshipsResponse");
    assert.equal(executed, 1);
    assert.equal(sessions.length, 2);
    assert.equal(requests.length, 2);
    assert.ok(requests[0].body.includes("task"));
    assert.deepEqual(requests[1].body, requests[0].body);
    for (const { headers } of requests) {
        assert.equal(headers[":path"], "/authzed.api.v1.PermissionsService/DeleteRelationships");
        assert.equal(headers.authorization, "Bearer test-key");
        assert.equal(headers["x-trace-id"], "original");
    }
    const ms = Number.parseInt(String(requests[1].headers["grpc-timeout"]), 10);
    assert.ok(ms > 0 && ms < options.timeoutMs);
    if (!sessions[1].destroyed) await once(sessions[1], "close", { signal: AbortSignal.timeout(2000) });
    assert.equal(sessions[0].destroyed, false);
});

test("two refused streams surface Unavailable with the second cause", async (t) => {
    const { client, requests, sessions } = await fixture(t, (stream) => stream.close(REFUSED));
    await assert.rejects(client.deleteRelationships(input, options), (e) => {
        assert.ok(e instanceof ConnectError && e.code === Code.Unavailable);
        assert.ok(e.cause instanceof ConnectError);
        return true;
    });
    assert.equal(requests.length, 2);
    assert.equal(sessions.length, 2);
});

test("a single server-streaming input is replayed before headers", async (t) => {
    const { client, requests, sessions } = await fixture(t, (stream, n) =>
        n === 1 ? stream.close(REFUSED) : success(stream),
    );
    const responses = await Array.fromAsync(client.readRelationships(input, options));
    assert.deepEqual(
        responses.map((r) => r.$typeName),
        ["authzed.api.v1.ReadRelationshipsResponse"],
    );
    assert.equal(sessions.length, 2);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].body, requests[1].body);
});

test("a server-streaming call can recover when refused before the peer reads the body", async (t) => {
    const { client, requests, sessions } = await fixture(t, success, true);
    const responses = await Array.fromAsync(client.readRelationships(input, options));
    assert.deepEqual(
        responses.map((r) => r.$typeName),
        ["authzed.api.v1.ReadRelationshipsResponse"],
    );
    assert.equal(sessions.length, 2);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].body.includes("task"));
});

test("a reset after a partial response never replays a stream", async (t) => {
    const { client, requests } = await fixture(t, (stream) => {
        stream.respond({ "content-type": "application/grpc" });
        stream.write(Buffer.alloc(5), () => stream.close(REFUSED));
    });
    const iterator = client.readRelationships(input, options)[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).done, false);
    await assert.rejects(iterator.next());
    assert.equal(requests.length, 1);
});

test("a unary refusal after headers never repeats the write", async (t) => {
    const { client, requests } = await fixture(t, (stream) => {
        stream.respond({ "content-type": "application/grpc" });
        setImmediate(() => stream.close(REFUSED));
    });
    await assert.rejects(client.deleteRelationships(input, options));
    assert.equal(requests.length, 1);
});

test("client streaming cannot be replayed", async (t) => {
    const { client, requests } = await fixture(t, (stream) => stream.close(REFUSED));
    async function* changes() {
        yield {};
    }
    await assert.rejects(client.importBulkRelationships(changes(), options));
    assert.equal(requests.length, 1);
});

for (const count of [0, 2]) {
    test(`a server stream with ${count} input messages is not replayable`, async (t) => {
        const { transport, requests } = await fixture(t, (stream) => stream.close(REFUSED));
        async function* inputs() {
            for (let i = 0; i < count; i++) yield input;
        }
        await assert.rejects(
            transport.stream(
                PermissionsService.method.readRelationships,
                undefined,
                options.timeoutMs,
                undefined,
                inputs(),
            ),
        );
        assert.equal(requests.length, 1);
    });
}

test("a call without a deadline cannot start recovery", async (t) => {
    const { client, requests } = await fixture(t, (stream) => stream.close(REFUSED));
    await assert.rejects(client.deleteRelationships(input));
    assert.equal(requests.length, 1);
});

test("a concurrent Unavailable response cannot inherit a sibling's refusal", async (t) => {
    const { client, requests } = await fixture(t, (stream, n, headers) => {
        if (headers["x-trace-id"] === "other") {
            stream.respond({
                "content-type": "application/grpc",
                "grpc-status": "14",
                "grpc-message": "NGHTTP2_REFUSED_STREAM",
            });
            stream.end();
        } else if (n <= 2) stream.close(REFUSED);
        else success(stream);
    });
    await Promise.all([
        client.deleteRelationships(input, options),
        assert.rejects(client.deleteRelationships(input, { ...options, headers: { "x-trace-id": "other" } }), {
            code: Code.Unavailable,
        }),
    ]);
    assert.equal(requests.filter(({ headers }) => headers["x-trace-id"] === "other").length, 1);
    assert.equal(requests.length, 3);
});

for (const code of [constants.NGHTTP2_CANCEL, constants.NGHTTP2_INTERNAL_ERROR, constants.NGHTTP2_PROTOCOL_ERROR]) {
    test(`an HTTP/2 reset with code ${code} never replays a write`, async (t) => {
        const { client, requests } = await fixture(t, (stream) => stream.close(code));
        await assert.rejects(client.deleteRelationships(input, options));
        assert.equal(requests.length, 1);
    });
}

test("GOAWAY without a refusal does not replay a processed write", async (t) => {
    const { client, requests } = await fixture(t, (stream) => {
        stream.session?.goaway(constants.NGHTTP2_NO_ERROR, stream.id);
        stream.close(constants.NGHTTP2_NO_ERROR);
    });
    await assert.rejects(client.deleteRelationships(input, options));
    assert.equal(requests.length, 1);
});

test("cancellation prevents recovery", async (t) => {
    const controller = new AbortController();
    const { client, sessions } = await fixture(t, (stream) => {
        controller.abort();
        stream.close(REFUSED);
    });
    await assert.rejects(client.deleteRelationships(input, { ...options, signal: controller.signal }), {
        code: Code.Canceled,
    });
    assert.equal(sessions.length, 1);
});

test("an already canceled call opens no connection", async (t) => {
    const { client, sessions } = await fixture(t, () => assert.fail("unexpected request"));
    await assert.rejects(client.deleteRelationships(input, { ...options, signal: AbortSignal.abort() }), {
        code: Code.Canceled,
    });
    assert.equal(sessions.length, 0);
});

test("cancellation during connection setup prevents late headers on the shared session", {
    timeout: 5000,
}, async (t) => {
    const controller = new AbortController();
    const { client, requests, sessions } = await fixture(t, success);
    const connect = Http2SessionManager.prototype.connect;
    const connected = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    // Hold the real handshake result until cancellation has reached the RPC.
    t.mock.method(
        Http2SessionManager.prototype,
        "connect",
        async function (this: Http2SessionManager) {
            const state = await connect.call(this);
            connected.resolve();
            await resume.promise;
            return state;
        },
        { times: 1 },
    );
    const canceled = client.deleteRelationships(input, { ...options, signal: controller.signal });
    await connected.promise;
    controller.abort();
    resume.resolve();
    await assert.rejects(canceled, { code: Code.Canceled });
    await client.deleteRelationships(input, options);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].state.lastProcStreamID, 1);
    assert.equal(requests.length, 1);
});

for (const timeoutMs of [options.timeoutMs, undefined]) {
    test(`cancellation while request reconnects never sends late headers (timeoutMs=${timeoutMs})`, {
        timeout: 5000,
    }, async (t) => {
        const controller = new AbortController();
        const { client, sessions, requests, server } = await fixture(t, success);
        const received: number[] = [];
        server.on("stream", (stream) => received.push(stream.id ?? -1));
        const request = Http2SessionManager.prototype.request;
        const reconnected = Promise.withResolvers<void>();
        t.mock.method(
            Http2SessionManager.prototype,
            "request",
            async function (this: Http2SessionManager, ...args: Parameters<typeof request>) {
                this.abort();
                const pending = request.apply(this, args);
                controller.abort();
                try {
                    return await pending;
                } finally {
                    reconnected.resolve();
                }
            },
            { times: 1 },
        );
        await assert.rejects(client.deleteRelationships(input, { timeoutMs, signal: controller.signal }), {
            code: Code.Canceled,
        });
        await reconnected.promise;
        await client.deleteRelationships(input, { timeoutMs });
        assert.deepEqual(received, [1]);
        assert.equal(sessions.at(-1)?.state.lastProcStreamID, 1);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].headers["content-type"], "application/grpc+proto");
        if (timeoutMs === undefined) assert.equal(requests[0].headers["grpc-timeout"], undefined);
    });
}

test("a deadline reached while the recovery request reconnects prevents a late write", async (t) => {
    const { client, requests, server } = await fixture(t, (stream, n) => {
        if (n === 1) stream.close(REFUSED);
        else success(stream);
    });
    const received: number[] = [];
    server.on("stream", (stream) => received.push(stream.id ?? -1));
    const request = Http2SessionManager.prototype.request;
    let attempts = 0;
    t.mock.method(
        Http2SessionManager.prototype,
        "request",
        function (this: Http2SessionManager, ...args: Parameters<typeof request>) {
            if (++attempts === 1) return request.apply(this, args);
            this.abort();
            const pending = request.apply(this, args);
            const expired = performance.now() + options.timeoutMs;
            t.mock.method(performance, "now", () => expired);
            return pending;
        },
    );
    await assert.rejects(client.deleteRelationships(input, options), { code: Code.DeadlineExceeded });
    assert.equal(attempts, 2);
    assert.deepEqual(received, [1]);
    assert.equal(requests.length, 1);
});

test("cancellation closes the recovery connection without interrupting the shared one", async (t) => {
    const controller = new AbortController();
    const { client, sessions, requests } = await fixture(t, (stream, n) => {
        if (n === 1) stream.close(REFUSED);
        else controller.abort();
    });
    await assert.rejects(client.deleteRelationships(input, { ...options, signal: controller.signal }), {
        code: Code.Canceled,
    });
    if (!sessions[1].destroyed) await once(sessions[1], "close", { signal: AbortSignal.timeout(2000) });
    assert.equal(sessions[0].destroyed, false);
    assert.equal(requests.length, 2);
});

test("a refusal after the deadline never opens a second connection", async (t) => {
    const { client, sessions } = await fixture(t, (stream) => {
        // Model a delayed timer callback while the monotonic deadline has already passed.
        const expired = performance.now() + options.timeoutMs;
        t.mock.method(performance, "now", () => expired);
        stream.close(REFUSED);
    });
    await assert.rejects(client.deleteRelationships(input, options), { code: Code.DeadlineExceeded });
    assert.equal(sessions.length, 1);
});

test("a second attempt stays under the original deadline", async (t) => {
    const { client, requests } = await fixture(t, (stream, n) => {
        if (n === 1) setTimeout(() => stream.close(REFUSED), 100);
    });
    await assert.rejects(client.deleteRelationships(input, { timeoutMs: 300 }), { code: Code.DeadlineExceeded });
    assert.equal(requests.length, 2);
    assert.ok(Number.parseInt(String(requests[1].headers["grpc-timeout"]), 10) < 250);
});

test("connection failure after a refusal does not loop", async (t) => {
    const { client, requests, server } = await fixture(t, (stream) => {
        server.close();
        stream.close(REFUSED);
    });
    await assert.rejects(client.deleteRelationships(input, options), { code: Code.Unavailable });
    assert.equal(requests.length, 1);
});
