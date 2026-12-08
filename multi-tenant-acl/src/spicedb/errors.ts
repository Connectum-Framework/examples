/**
 * How a failure of the access backend is told to a caller.
 *
 * @module spicedb/errors
 */

import { Code, ConnectError } from "@connectrpc/connect";
import type { SpiceDb } from "./client.ts";

/** Backend faults: unreachable or too slow is UNAVAILABLE, anything else is a server fault. */
export function backendError(cause: unknown): ConnectError {
    const error = ConnectError.from(cause);
    const unavailable =
        error.code === Code.Unavailable || error.code === Code.DeadlineExceeded || error.code === Code.Unknown;
    return new ConnectError(
        unavailable ? "access backend is unavailable" : "access backend failed",
        unavailable ? Code.Unavailable : Code.Internal,
        undefined,
        undefined,
        cause,
    );
}

/**
 * Wraps every operation so that a SpiceDB failure reaches the caller as
 * UNAVAILABLE or INTERNAL. Without it a SpiceDB answer such as PERMISSION_DENIED
 * (a wrong preshared key) would be passed to the API caller as if it were the
 * caller's own missing permission.
 */
export function guardSpiceDb(inner: SpiceDb): SpiceDb {
    const guard =
        <A extends unknown[], R>(operation: (...args: A) => Promise<R>) =>
        async (...args: A): Promise<R> => {
            try {
                return await operation(...args);
            } catch (cause) {
                throw backendError(cause);
            }
        };
    return {
        check: guard((item) => inner.check(item)),
        checkBulk: guard((items) => inner.checkBulk(items)),
        lookupResources: guard((query) => inner.lookupResources(query)),
        readRelationships: guard((query) => inner.readRelationships(query)),
        writeRelationships: guard((changes) => inner.writeRelationships(changes)),
        deleteRelationships: guard((query) => inner.deleteRelationships(query)),
    };
}
