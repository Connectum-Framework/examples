/**
 * Composition root: the five services behind one interceptor chain.
 *
 * Chain order matters and is the same for every call:
 * 1. error handler, so every later failure is turned into a Connect error;
 * 2. authentication against the identity provider's keys; it accepts access tokens only
 *    (an ID token of the same provider is refused, see `auth/accessTokenAuth.ts`) and
 *    sets who is calling;
 * 3. proto authorization with `defaultPolicy: "deny"`: a service nobody annotated is
 *    closed. The business services declare `default_policy: "allow"`, so any
 *    authenticated caller reaches the next step, and roles are not used;
 * 4. the ACL interceptor, which reads each method's `method_acl` and asks SpiceDB
 *    whether the caller may act on the object the request names;
 * 5. the default interceptors (validation, timeout and the rest), after access has
 *    been decided, with their own error handler switched off because step 1 has one.
 *
 * Construction fails if any method of the services declares no access rule.
 *
 * @module server
 */

import type { Interceptor } from "@connectrpc/connect";
import { createProtoAuthzInterceptor, getPublicMethods } from "@connectum/auth/proto";
import type { Server } from "@connectum/core";
import { createServer } from "@connectum/core";
import { Healthcheck } from "@connectum/healthcheck";
import { createDefaultInterceptors, createErrorHandlerInterceptor } from "@connectum/interceptors";
import { Reflection } from "@connectum/reflection";
import { AccessService } from "#gen/taskboard/v1/access_service_pb.ts";
import { OrganizationService } from "#gen/taskboard/v1/organization_service_pb.ts";
import { ProjectService } from "#gen/taskboard/v1/project_service_pb.ts";
import { TaskService } from "#gen/taskboard/v1/task_service_pb.ts";
import { TeamService } from "#gen/taskboard/v1/team_service_pb.ts";
import { createAclInterceptor } from "./acl/aclInterceptor.ts";
import { createAccessTokenAuthInterceptor } from "./auth/accessTokenAuth.ts";
import type { Db } from "./db/client.ts";
import { createAccessService } from "./services/accessService.ts";
import { createOrganizationService } from "./services/organizationService.ts";
import { createProjectService } from "./services/projectService.ts";
import { createTaskService } from "./services/taskService.ts";
import { createTeamService } from "./services/teamService.ts";
import type { SpiceDb } from "./spicedb/client.ts";
import { guardSpiceDb } from "./spicedb/errors.ts";

/** Descriptors of the services whose methods must all declare an access rule. */
const BUSINESS_SERVICES = [OrganizationService, TeamService, ProjectService, TaskService, AccessService];

/**
 * Health and reflection answer without a token. Both interceptors that look at a token
 * must let them by: the JWT interceptor skips them, and the authorization interceptor,
 * whose default is deny, needs an explicit allow rule because they carry no proto option.
 */
const INFRASTRUCTURE_METHODS = [
    "grpc.health.v1.Health/*",
    "grpc.reflection.v1.ServerReflection/*",
    "grpc.reflection.v1alpha.ServerReflection/*",
];

/** Largest request message accepted. Authentication runs after a message is read, so the bound limits what an unauthenticated caller can make the process buffer. */
const MAX_REQUEST_BYTES = 1024 * 1024;

/** Options of {@link buildServer}. */
export interface BuildServerOptions {
    readonly db: Db;
    readonly spicedb: SpiceDb;
    /** Where the identity provider publishes its signing keys; fetched lazily, on the first token. */
    readonly jwksUri: string;
    /** `iss` every token must carry. */
    readonly issuer: string;
    /** `aud` every token must carry. */
    readonly audience: string;
    /** TCP port; 0 picks a free one. */
    readonly port: number;
    /**
     * Serve Connect over HTTP/1.1 (`true`) instead of gRPC over plaintext h2c (`false`).
     * On a plaintext listener the two are mutually exclusive in `@connectum/core`.
     */
    readonly allowHTTP1?: boolean;
}

/**
 * Builds the server; call `start()` on the result.
 *
 * @throws Error when a method of the business services has no enforceable access
 *         declaration, naming each such method.
 */
export function buildServer(options: BuildServerOptions): Server {
    // Every SpiceDB call a handler makes goes through the guard, so a backend failure is
    // told to the caller as UNAVAILABLE or INTERNAL and never as their own PERMISSION_DENIED.
    const spicedb = guardSpiceDb(options.spicedb);
    const { db } = options;

    const interceptors: Interceptor[] = [
        createErrorHandlerInterceptor(),
        createAccessTokenAuthInterceptor({
            jwksUri: options.jwksUri,
            issuer: options.issuer,
            audience: options.audience,
            // Pinned so a token signed with a different algorithm family is refused.
            algorithms: ["RS256"],
            skipMethods: [...getPublicMethods(BUSINESS_SERVICES), ...INFRASTRUCTURE_METHODS],
        }),
        createProtoAuthzInterceptor({
            defaultPolicy: "deny",
            rules: [{ name: "infrastructure", methods: INFRASTRUCTURE_METHODS, effect: "allow" }],
        }),
        createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }),
        ...createDefaultInterceptors({ errorHandler: false }),
    ];

    return createServer({
        services: [
            createOrganizationService({ db, spicedb }),
            createTeamService({ db, spicedb }),
            createProjectService({ db, spicedb }),
            createTaskService({ db, spicedb }),
            createAccessService({ db, spicedb }),
        ],
        port: options.port,
        readMaxBytes: MAX_REQUEST_BYTES,
        host: "0.0.0.0",
        allowHTTP1: options.allowHTTP1 ?? false,
        protocols: [Healthcheck({ httpEnabled: true }), Reflection()],
        interceptors,
        shutdown: { autoShutdown: true, timeout: 10_000 },
    });
}
