/**
 * Prepares Zitadel for the example: one project and one service account per demo
 * person, then hands the result to the other containers through files.
 *
 * Run it with `node scripts/bootstrap-zitadel.ts` after Zitadel is up. It needs:
 * - `ZITADEL_PAT_FILE`: the personal access token Zitadel writes for its first
 *   instance (`ZITADEL_FIRSTINSTANCE_PATPATH`);
 * - `ZITADEL_URL`: Zitadel's address as the compose network sees it. The host name
 *   must match Zitadel's `ExternalDomain`, otherwise Zitadel does not recognise its
 *   own instance;
 * - `BOOTSTRAP_OUT`: the directory that receives `project.json` and `users.json`.
 *
 * Every step looks for the object first and creates it only when it is missing, so
 * a repeated run finds the same organization, project and users and ends with the
 * same ids. The one thing that changes is each user's client secret: Zitadel shows
 * a secret only at the moment it is generated, so a run that cannot read the old
 * one asks for a new one with `AddSecret`, which replaces the previous secret. That
 * is safe because `users.json` is rewritten in the same run with the new secrets.
 * Processes that cached an old secret (a token fetched earlier stays valid until it
 * expires) must read `users.json` again.
 *
 * @module bootstrap-zitadel
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ConnectError, createClient, type Interceptor } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { OrganizationService } from "#gen/vendor/zitadel/org/v2/org_service_pb.ts";
import { ProjectService } from "#gen/vendor/zitadel/project/v2/project_service_pb.ts";
import { AccessTokenType } from "#gen/vendor/zitadel/user/v2/user_pb.ts";
import { UserService } from "#gen/vendor/zitadel/user/v2/user_service_pb.ts";

/** Name of the Zitadel project; its id becomes the `aud` of every token. */
const PROJECT_NAME = "taskboard";

/**
 * The demo people. Their service-account usernames double as the OAuth client ids
 * (`client_credentials` uses the machine user's username as the client id).
 */
const PEOPLE = ["alice", "bob", "carol", "dave", "erin", "frank"] as const;

const DEFAULT_TIMEOUT_MS = 120_000;
const RETRY_INTERVAL_MS = 2_000;

/** One entry of `users.json`. */
interface UserEntry {
    readonly clientId: string;
    readonly clientSecret: string;
    /** Zitadel user id: the `sub` of the user's tokens. */
    readonly sub: string;
}

function requiredEnv(name: string): string {
    const value = process.env[name];
    if (value === undefined || value === "") {
        throw new Error(`${name} is not set`);
    }
    return value;
}

/** Writes through a temporary file so a reader never sees a half-written JSON. */
function writeJsonAtomically(path: string, value: unknown): void {
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
    renameSync(temporary, path);
}

function describe(error: unknown): string {
    return error instanceof ConnectError ? error.message : String(error);
}

async function main(): Promise<void> {
    const baseUrl = requiredEnv("ZITADEL_URL");
    const outDir = requiredEnv("BOOTSTRAP_OUT");
    const pat = readFileSync(requiredEnv("ZITADEL_PAT_FILE"), "utf8").trim();
    const timeoutMs = Number(process.env.BOOTSTRAP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);

    const bearer: Interceptor = (next) => (request) => {
        request.header.set("authorization", `Bearer ${pat}`);
        return next(request);
    };
    const transport = createGrpcTransport({ baseUrl, interceptors: [bearer] });
    const organizations = createClient(OrganizationService, transport);
    const projects = createClient(ProjectService, transport);
    const users = createClient(UserService, transport);

    // Zitadel accepts connections a while before it can serve its first instance,
    // and the PAT is valid only once that instance exists. The first successful
    // ListOrganizations proves both.
    const deadline = Date.now() + timeoutMs;
    let organizationId = "";
    for (;;) {
        try {
            // The call gets only the time that is left: a Zitadel that accepts the request and
            // never answers would otherwise hold this await past the deadline checked below.
            const { result } = await organizations.listOrganizations(
                {},
                { timeoutMs: Math.max(1, deadline - Date.now()) },
            );
            const first = result[0];
            if (first === undefined) {
                throw new Error("Zitadel has no organization yet");
            }
            organizationId = first.id;
            break;
        } catch (error) {
            if (Date.now() >= deadline) {
                throw new Error(`Zitadel at ${baseUrl} was not ready after ${timeoutMs} ms: ${describe(error)}`);
            }
            await sleep(RETRY_INTERVAL_MS);
        }
    }
    console.log(`organization ${organizationId}`);

    const found = await projects.listProjects({
        filters: [{ filter: { case: "projectNameFilter", value: { projectName: PROJECT_NAME } } }],
    });
    let projectId = found.projects.find((project) => project.organizationId === organizationId)?.projectId;
    if (projectId === undefined) {
        projectId = (await projects.createProject({ organizationId, name: PROJECT_NAME })).projectId;
        console.log(`project ${PROJECT_NAME} created: ${projectId}`);
    } else {
        console.log(`project ${PROJECT_NAME} found: ${projectId}`);
    }

    const entries: Record<string, UserEntry> = {};
    for (const name of PEOPLE) {
        const existing = await users.listUsers({
            queries: [
                { query: { case: "userNameQuery", value: { userName: name } } },
                { query: { case: "organizationIdQuery", value: { organizationId } } },
            ],
        });
        let sub = existing.result.find((user) => user.username === name)?.userId;
        if (sub === undefined) {
            sub = (
                await users.createUser({
                    organizationId,
                    username: name,
                    userType: {
                        case: "machine",
                        value: {
                            name,
                            description: `taskboard demo user ${name}`,
                            accessTokenType: AccessTokenType.JWT,
                        },
                    },
                })
            ).id;
            console.log(`user ${name} created: ${sub}`);
        } else {
            console.log(`user ${name} found: ${sub}`);
        }
        const { clientSecret } = await users.addSecret({ userId: sub });
        entries[name] = { clientId: name, clientSecret, sub };
    }

    mkdirSync(outDir, { recursive: true });
    writeJsonAtomically(join(outDir, "users.json"), entries);
    // project.json is written last: the app waits for it, and by then every
    // account it will meet already exists.
    writeJsonAtomically(join(outDir, "project.json"), { projectId });
    console.log(`wrote users.json and project.json to ${outDir}`);
}

try {
    await main();
} catch (error) {
    console.error(`bootstrap failed: ${describe(error)}`);
    process.exit(1);
}
