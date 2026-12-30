/**
 * Authentication that accepts ZITADEL access tokens only.
 *
 * ZITADEL signs access tokens and ID tokens with the same key and the same `iss`, and
 * with the project-audience scope the ID token's `aud` names the project too. A plain
 * signature, issuer and audience check therefore accepts an ID token as a bearer
 * credential (probe: `runs/id-token-probe-2026-11-24.md` of the change). `@connectum/auth`
 * 1.3.0 has no option to tell the two kinds apart, so the example verifies with
 * `createAuthInterceptor` and checks the kind itself.
 *
 * @module auth/accessTokenAuth
 */

import { Code, ConnectError } from "@connectrpc/connect";
import type { AuthContext } from "@connectum/auth";
import { createAuthInterceptor } from "@connectum/auth";
import type { JWTVerifyGetKey } from "jose";
import { createRemoteJWKSet, jwtVerify } from "jose";

/**
 * One text for every refusal. A thrown `ConnectError` reaches the client unchanged, so
 * the reason (bad signature, wrong audience, ID token) is not told to the caller.
 */
const REFUSAL = "Authentication failed";

/** Options of {@link verifyAccessToken}. */
export interface AccessTokenVerifyOptions {
    /** Key or key resolver the signature is checked against. */
    readonly key: CryptoKey | JWTVerifyGetKey;
    /** `iss` the token must carry. */
    readonly issuer: string;
    /** `aud` the token must carry. */
    readonly audience: string;
    /** Signature algorithms accepted; pinned so a token signed with another family is refused. */
    readonly algorithms: string[];
}

/**
 * Verifies a bearer token and returns the caller, or throws `Unauthenticated`.
 *
 * Beyond signature, issuer, audience and `exp`, a token must be an access token:
 * ZITADEL puts `jti` only into JWT access tokens and `auth_time` only into ID tokens
 * (https://zitadel.com/docs/apis/openidoauth/claims). Either check alone separates the
 * two kinds today; both are kept so that a change in one claim's presence does not
 * silently reopen the door.
 *
 * @throws {ConnectError} `Unauthenticated: Authentication failed` for every refusal.
 */
export async function verifyAccessToken(token: string, options: AccessTokenVerifyOptions): Promise<AuthContext> {
    const verifyOptions = {
        issuer: options.issuer,
        audience: options.audience,
        algorithms: options.algorithms,
        requiredClaims: ["exp"],
    };
    let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
    try {
        // The overloads of `jwtVerify` take a key or a resolver, not a union of both.
        ({ payload } =
            typeof options.key === "function"
                ? await jwtVerify(token, options.key, verifyOptions)
                : await jwtVerify(token, options.key, verifyOptions));
    } catch (err) {
        // Every failure, a bad token and an unreachable key set alike, is a refusal with the
        // same text as the built-in JWT interceptor; the reason stays out of the response.
        throw new ConnectError(REFUSAL, Code.Unauthenticated, undefined, undefined, err);
    }

    if (typeof payload.jti !== "string" || payload.auth_time !== undefined) {
        throw new ConnectError(REFUSAL, Code.Unauthenticated);
    }
    if (typeof payload.sub !== "string" || payload.sub.length === 0) {
        throw new ConnectError(REFUSAL, Code.Unauthenticated);
    }

    const claims = payload as Record<string, unknown>;
    return {
        subject: payload.sub,
        name: typeof claims.name === "string" ? claims.name : undefined,
        roles: [],
        scopes: typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [],
        claims,
        type: "jwt",
        expiresAt: payload.exp ? new Date(payload.exp * 1000) : undefined,
    };
}

/** Options of {@link createAccessTokenAuthInterceptor}. */
export interface AccessTokenAuthOptions {
    /** Where the identity provider publishes its signing keys; fetched lazily, on the first token. */
    readonly jwksUri: string;
    readonly issuer: string;
    readonly audience: string;
    readonly algorithms: string[];
    /** Methods that answer without a token. */
    readonly skipMethods: string[];
}

/** Authentication interceptor that sets the caller from an access token and refuses ID tokens. */
export function createAccessTokenAuthInterceptor(options: AccessTokenAuthOptions) {
    const jwks = createRemoteJWKSet(new URL(options.jwksUri));
    return createAuthInterceptor({
        skipMethods: options.skipMethods,
        verifyCredentials: (token) =>
            verifyAccessToken(token, {
                key: jwks,
                issuer: options.issuer,
                audience: options.audience,
                algorithms: options.algorithms,
            }),
    });
}
