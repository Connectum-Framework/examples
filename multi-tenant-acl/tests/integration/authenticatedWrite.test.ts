import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { withAuthContext } from "@connectum/auth/testing";
import { eq } from "drizzle-orm";
import { generateKeyPair, SignJWT } from "jose";
import { OrganizationService } from "#gen/taskboard/v1/organization_service_pb.ts";
import { createAclInterceptor } from "../../src/acl/aclInterceptor.ts";
import { verifyAccessToken } from "../../src/auth/accessTokenAuth.ts";
import { createDb } from "../../src/db/client.ts";
import { organizations } from "../../src/db/schema.ts";
import { createOrganizationService } from "../../src/services/organizationService.ts";
import { createSpiceDb, createSpiceDbTransport, spiceDbConfigFromEnv } from "../../src/spicedb/client.ts";

it("a signed token with an invalid subject cannot create an organization or an owner relationship", async (t) => {
    const url = process.env.DATABASE_URL;
    assert.ok(url);
    const db = createDb(url);
    t.after(() => db.$client.end());
    const calls: string[] = [];
    const spicedb = new Proxy(createSpiceDb(createSpiceDbTransport(spiceDbConfigFromEnv())), {
        get(target, key, receiver) {
            calls.push(String(key));
            return Reflect.get(target, key, receiver);
        },
    });
    const service = createOrganizationService({ db, spicedb });
    const interceptor = createAclInterceptor({ spicedb, services: [OrganizationService] });
    const transport = createRouterTransport(
        (router) => service.register(router, { wrapHandlers: (_descriptor, handlers) => handlers as never }),
        { router: { interceptors: [interceptor] } },
    );
    const issuer = "http://zitadel:8080";
    const audience = "taskboard";
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const token = await new SignJWT({ iss: issuer, aud: audience, sub: "invalid@example.org", jti: randomUUID() })
        .setProtectedHeader({ alg: "RS256", typ: "JWT" })
        .setExpirationTime("1h")
        .sign(privateKey);
    const auth = await verifyAccessToken(token, { key: publicKey, issuer, audience, algorithms: ["RS256"] });
    const client = createClient(OrganizationService, transport);
    const name = randomUUID();
    await assert.rejects(
        withAuthContext(auth, () => client.createOrganization({ name })),
        { code: Code.Unauthenticated },
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(await db.select().from(organizations).where(eq(organizations.name, name)), []);
});
