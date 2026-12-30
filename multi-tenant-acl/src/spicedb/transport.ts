import { constants } from "node:http2";
import { clone, type Message } from "@bufbuild/protobuf";
import { Code, ConnectError, type Interceptor, type Transport } from "@connectrpc/connect";
import { createGrpcTransport, Http2SessionManager } from "@connectrpc/connect-node";

/** One connection pool, with the reset evidence scoped to a single outgoing RPC. */
export function createRecoveringTransport(baseUrl: string, authenticate: Interceptor): Transport {
    const shared = new Http2SessionManager(baseUrl);

    function call(timeoutMs: number | undefined): Transport {
        const deadline = timeoutMs && timeoutMs > 0 ? performance.now() + timeoutMs : undefined;
        let fresh: Http2SessionManager | undefined;
        let freshStreamOpened = false;
        let responseStarted = false;
        let refused = false;
        let signal: AbortSignal;

        function remaining() {
            signal.throwIfAborted();
            if (deadline === undefined) return undefined;
            const ms = Math.floor(deadline - performance.now());
            if (ms <= 0) throw new ConnectError("deadline exceeded", Code.DeadlineExceeded);
            return ms;
        }

        const recover: Interceptor = (next) => async (req) => {
            signal = req.signal;
            if (deadline === undefined || (req.stream && req.method.methodKind !== "server_streaming"))
                return next(req);

            // A server-streaming input is an iterator. Only replay it if it actually
            // finished after one message. Never pull a second time from the source.
            let single: Message | undefined;
            async function* capture(input: AsyncIterable<Message>) {
                let count = 0;
                let value: Message | undefined;
                for await (const item of input) {
                    count++;
                    value = clone(req.method.input, item);
                    yield value;
                }
                if (count === 1) single = value;
            }
            const request = req.stream
                ? { ...req, message: capture(req.message) }
                : { ...req, message: clone(req.method.input, req.message) };
            try {
                return await next(request);
            } catch (error) {
                if (!refused || responseStarted || (request.stream && !single)) throw error;
            }

            remaining();
            refused = false;
            fresh = new Http2SessionManager(baseUrl);
            try {
                if (request.stream && single) {
                    const value = single;
                    request.message = (async function* () {
                        yield value;
                    })();
                }
                return await next(request);
            } catch (error) {
                if (!freshStreamOpened) fresh.abort();
                if (!refused || responseStarted) throw error;
                remaining();
                throw new ConnectError(
                    "SpiceDB refused both HTTP/2 streams",
                    Code.Unavailable,
                    undefined,
                    undefined,
                    error,
                );
            }
        };

        return createGrpcTransport({
            baseUrl,
            interceptors: [authenticate, recover],
            sessionManager: {
                authority: shared.authority,
                notifyResponseByteRead: (stream) => (fresh ?? shared).notifyResponseByteRead(stream),
                async request(method, path, headers, options) {
                    const manager = fresh ?? shared;
                    remaining();
                    if ((await manager.connect()) === "error") throw manager.error();
                    remaining();
                    // request() can reconnect again. Connect-ES 2.3.0 and 2.4.1 read
                    // headers after that wait, immediately before opening the stream.
                    // Keep the reconnect tests when upgrading this dependency.
                    const key = deadline === undefined ? "content-type" : "grpc-timeout";
                    const original = headers[key];
                    Object.defineProperty(headers, key, {
                        enumerable: true,
                        get() {
                            const ms = remaining();
                            return ms === undefined ? original : `${ms}m`;
                        },
                    });
                    const stream = await manager.request(method, path, headers, options);
                    if (fresh) {
                        freshStreamOpened = true;
                        const session = stream.session;
                        stream.once("close", () => session?.close());
                    }
                    const started = () => {
                        responseStarted = true;
                    };
                    stream.once("headers", started);
                    stream.once("response", started);
                    stream.once("error", () => {
                        // Only REFUSED_STREAM guarantees the peer did not process the request.
                        refused = stream.rstCode === constants.NGHTTP2_REFUSED_STREAM;
                    });
                    return stream;
                },
            },
        });
    }

    return {
        unary(method, signal, ms, headers, input, context) {
            return call(ms).unary(method, signal, ms, headers, input, context);
        },
        stream(method, signal, ms, headers, input, context) {
            return call(ms).stream(method, signal, ms, headers, input, context);
        },
    };
}
