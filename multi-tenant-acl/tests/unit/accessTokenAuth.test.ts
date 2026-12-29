/**
 * Only access tokens authenticate a call. The tokens here are signed with a real key
 * pair and checked by the real verifier; the claim sets copy what ZITADEL put into its
 * access token and ID token in the recorded probe (same key, same `iss`, same project
 * in `aud`; `jti` only in the access token, `auth_time` and `amr` only in the ID token).
 *
 * @module tests/unit/accessTokenAuth
 */

import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Code, ConnectError } from "@connectrpc/connect";
import { generateKeyPair, SignJWT } from "jose";
import type { AccessTokenVerifyOptions } from "../../src/auth/accessTokenAuth.ts";
import { verifyAccessToken } from "../../src/auth/accessTokenAuth.ts";

const ISSUER = "http://zitadel:8080";
const PROJECT_ID = "401002781965549575";
const CLIENT_ID = "alice";
const SUBJECT = "401002782099767303";

let privateKey: CryptoKey;
let options: AccessTokenVerifyOptions;

before(async () => {
    const pair = await generateKeyPair("RS256");
    privateKey = pair.privateKey;
    options = { key: pair.publicKey, issuer: ISSUER, audience: PROJECT_ID, algorithms: ["RS256"] };
});

/** Signs a token the way the identity provider does: RS256, `typ: JWT`, one key. */
async function sign(claims: Record<string, unknown>): Promise<string> {
    return await new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: "k1" })
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(privateKey);
}

/** Claims of a ZITADEL JWT access token requested with the project-audience scope. */
function accessTokenClaims(): Record<string, unknown> {
    return { iss: ISSUER, sub: SUBJECT, aud: [PROJECT_ID], client_id: CLIENT_ID, jti: "V2_1-at_1" };
}

/** Claims of the ID token returned beside it by the same request. */
function idTokenClaims(): Record<string, unknown> {
    return {
        iss: ISSUER,
        sub: SUBJECT,
        aud: [PROJECT_ID, CLIENT_ID],
        auth_time: 1_700_000_000,
        amr: ["pwd"],
        azp: CLIENT_ID,
        client_id: CLIENT_ID,
        at_hash: "o5TIYTLpSTDDcBMv_ah-Dg",
    };
}

async function refusal(token: string, opts: AccessTokenVerifyOptions = options): Promise<ConnectError> {
    try {
        await verifyAccessToken(token, opts);
    } catch (err) {
        assert.ok(err instanceof ConnectError, "a refusal is a ConnectError");
        return err;
    }
    assert.fail("the token was accepted");
}

describe("verifyAccessToken", () => {
    it("accepts a token shaped like a ZITADEL access token and maps the caller", async () => {
        const auth = await verifyAccessToken(await sign(accessTokenClaims()), options);
        assert.equal(auth.subject, SUBJECT);
        assert.equal(auth.type, "jwt");
        assert.deepEqual(auth.roles, []);
        assert.ok(auth.expiresAt instanceof Date);
        assert.equal(auth.claims.jti, "V2_1-at_1");
    });

    it("keeps project role claims as metadata without turning them into object permissions", async () => {
        const key = `urn:zitadel:iam:org:project:${PROJECT_ID}:roles`;
        for (const claim of [{ editor: { "123": "tenant.example" } }, {}, null, "admin", [1]]) {
            const auth = await verifyAccessToken(await sign({ ...accessTokenClaims(), [key]: claim }), options);
            assert.deepEqual(auth.claims[key], claim);
            assert.deepEqual(auth.roles, []);
        }
    });

    it("refuses a token shaped like a ZITADEL ID token, though key, issuer and audience are right", async () => {
        const err = await refusal(await sign(idTokenClaims()));
        assert.equal(err.code, Code.Unauthenticated);
    });

    it("refuses a token without jti even when it has no auth_time", async () => {
        const { jti: _jti, ...withoutJti } = accessTokenClaims();
        const err = await refusal(await sign(withoutJti));
        assert.equal(err.code, Code.Unauthenticated);
    });

    it("refuses a token with a non-string jti", async () => {
        const err = await refusal(await sign({ ...accessTokenClaims(), jti: 7 }));
        assert.equal(err.code, Code.Unauthenticated);
    });

    it("refuses a token that has a jti and also auth_time", async () => {
        const err = await refusal(await sign({ ...accessTokenClaims(), auth_time: 1_700_000_000 }));
        assert.equal(err.code, Code.Unauthenticated);
    });

    it("keeps the checks of signature material: wrong issuer, wrong audience, no expiry, wrong key", async () => {
        const wrongIssuer = await sign({ ...accessTokenClaims(), iss: "http://other:8080" });
        const wrongAudience = await sign({ ...accessTokenClaims(), aud: ["alice"] });
        const noExpiry = await new SignJWT(accessTokenClaims()).setProtectedHeader({ alg: "RS256" }).sign(privateKey);
        const otherPair = await generateKeyPair("RS256");
        const foreign = await new SignJWT(accessTokenClaims())
            .setProtectedHeader({ alg: "RS256" })
            .setExpirationTime("1h")
            .sign(otherPair.privateKey);
        for (const token of [wrongIssuer, wrongAudience, noExpiry, foreign, "not-a-token"]) {
            assert.equal((await refusal(token)).code, Code.Unauthenticated);
        }
    });

    it("refuses a token without a usable subject", async () => {
        const { sub: _sub, ...withoutSub } = accessTokenClaims();
        assert.equal((await refusal(await sign(withoutSub))).code, Code.Unauthenticated);
        assert.equal((await refusal(await sign({ ...accessTokenClaims(), sub: "" }))).code, Code.Unauthenticated);
        assert.equal((await refusal(await sign({ ...accessTokenClaims(), sub: 7 }))).code, Code.Unauthenticated);
    });

    it("tells the caller nothing about the reason: every refusal has the same text", async () => {
        const reasons = [
            await sign(idTokenClaims()),
            await sign({ ...accessTokenClaims(), iss: "http://other:8080" }),
            await sign({ ...accessTokenClaims(), aud: ["alice"] }),
            "not-a-token",
        ];
        for (const token of reasons) {
            const err = await refusal(token);
            assert.equal(err.rawMessage, "Authentication failed");
            assert.equal(err.details.length, 0);
        }
    });

    it("works with a key resolver, as the remote key set is one", async () => {
        const pair = await generateKeyPair("RS256");
        const token = await new SignJWT(accessTokenClaims())
            .setProtectedHeader({ alg: "RS256", kid: "k1" })
            .setExpirationTime("1h")
            .sign(pair.privateKey);
        const auth = await verifyAccessToken(token, { ...options, key: async () => pair.publicKey });
        assert.equal(auth.subject, SUBJECT);
    });
});
