/**
 * The access rule declared in the proto contract is the one the interceptor
 * enforces: every decision (allow, hide, deny, refuse, fail closed) is driven
 * through a real in-memory RPC against a fake SpiceDB, and the construction
 * check is proved to refuse each shape of broken declaration.
 *
 * @module tests/unit/aclInterceptor
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DescMethod } from "@bufbuild/protobuf";
import { create, createFileRegistry, setExtension } from "@bufbuild/protobuf";
import {
    FileDescriptorProtoSchema,
    file_google_protobuf_descriptor,
    file_google_protobuf_empty,
    MethodOptionsSchema,
} from "@bufbuild/protobuf/wkt";
import type { Interceptor } from "@connectrpc/connect";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { createMockAuthContext, withAuthContext } from "@connectum/auth/testing";
import type { MethodAcl } from "#gen/acl/v1/options_pb.ts";
import { MethodAclSchema } from "#gen/acl/v1/options_pb.ts";
import { file_connectum_auth_v1_options, MethodAuthSchema, method_auth } from "#gen/connectum/auth/v1/options_pb.ts";
import { AccessService } from "#gen/taskboard/v1/access_service_pb.ts";
import { ObjectType } from "#gen/taskboard/v1/common_pb.ts";
import { OrganizationService } from "#gen/taskboard/v1/organization_service_pb.ts";
import { ProjectService } from "#gen/taskboard/v1/project_service_pb.ts";
import { TaskService } from "#gen/taskboard/v1/task_service_pb.ts";
import { TeamService } from "#gen/taskboard/v1/team_service_pb.ts";
import {
    CheckPermissionResponse_Permissionship,
    PermissionsService,
} from "#gen/vendor/authzed/api/v1/permission_service_pb.ts";
import { assertAclDeclared, createAclInterceptor, readMethodAcl } from "../../src/acl/aclInterceptor.ts";
import type { CheckItem } from "../../src/spicedb/client.ts";
import { createSpiceDb } from "../../src/spicedb/client.ts";

const BUSINESS_SERVICES = [OrganizationService, TeamService, ProjectService, TaskService, AccessService];

type Permissionship =
    (typeof CheckPermissionResponse_Permissionship)[keyof typeof CheckPermissionResponse_Permissionship];

/** One Check as the fake SpiceDB saw it on the wire. */
interface SeenCheck extends CheckItem {
    readonly fullyConsistent: boolean;
}

/** Answers a Check: a verdict, or an error the backend fails with. */
type Answer = (check: SeenCheck) => "yes" | "no" | ConnectError | Promise<"yes" | "no" | ConnectError>;

/** A SpiceDB stand-in that records every Check it receives. */
function fakeSpiceDb(answer: Answer, timeoutMs?: number) {
    const checks: SeenCheck[] = [];
    const transport = createRouterTransport(({ service }) => {
        service(PermissionsService, {
            async checkPermission(request) {
                const seen: SeenCheck = {
                    resource: { type: request.resource?.objectType ?? "", id: request.resource?.objectId ?? "" },
                    permission: request.permission,
                    subject: {
                        type: request.subject?.object?.objectType ?? "",
                        id: request.subject?.object?.objectId ?? "",
                    },
                    fullyConsistent: request.consistency?.requirement.case === "fullyConsistent",
                };
                checks.push(seen);
                const verdict = await answer(seen);
                if (verdict instanceof ConnectError) {
                    throw verdict;
                }
                const permissionship: Permissionship =
                    verdict === "yes"
                        ? CheckPermissionResponse_Permissionship.HAS_PERMISSION
                        : CheckPermissionResponse_Permissionship.NO_PERMISSION;
                return { permissionship };
            },
        });
    });
    return { spicedb: createSpiceDb(transport, timeoutMs === undefined ? {} : { timeoutMs }), checks };
}

/** Handler calls the application reached, per RPC name. */
interface Reached {
    readonly calls: string[];
}

/**
 * A TaskService/ProjectService/OrganizationService server behind the interceptor.
 * Handlers only note that they ran; `failWith` makes the task handler throw.
 */
function app(interceptor: Interceptor, failWith?: ConnectError) {
    const reached: Reached = { calls: [] };
    const transport = createRouterTransport(
        ({ service }) => {
            service(TaskService, {
                getTask() {
                    reached.calls.push("getTask");
                    if (failWith !== undefined) {
                        throw failWith;
                    }
                    return {};
                },
                createTask() {
                    reached.calls.push("createTask");
                    return {};
                },
                listAccessibleTasks() {
                    reached.calls.push("listAccessibleTasks");
                    return {};
                },
            });
            service(ProjectService, {
                getProject() {
                    reached.calls.push("getProject");
                    return {};
                },
            });
            service(OrganizationService, {
                createOrganization() {
                    reached.calls.push("createOrganization");
                    return {};
                },
                addMember() {
                    reached.calls.push("addMember");
                    return {};
                },
            });
        },
        { router: { interceptors: [interceptor] } },
    );
    return {
        reached,
        tasks: createClient(TaskService, transport),
        projects: createClient(ProjectService, transport),
        organizations: createClient(OrganizationService, transport),
    };
}

const alice = createMockAuthContext({ subject: "alice-sub" });

function as<T>(fn: () => Promise<T>): Promise<T> {
    return withAuthContext(alice, fn);
}

function ref(type: ObjectType, id: string) {
    return { type, id };
}

async function codeOf(call: Promise<unknown>): Promise<Code | undefined> {
    try {
        await call;
        return undefined;
    } catch (error) {
        return ConnectError.from(error).code;
    }
}

/** Reader that serves the real option for every method except those overridden. */
function readerWith(overrides: Record<string, MethodAcl | null>, counter?: { reads: string[] }) {
    return (method: DescMethod) => {
        counter?.reads.push(`${method.parent.name}/${method.name}`);
        const key = `${method.parent.name}/${method.name}`;
        if (key in overrides) {
            return overrides[key] ?? undefined;
        }
        return readMethodAcl(method);
    };
}

function checkRule(rule: { permission?: string; refField?: string; objectTypes?: string[] }): MethodAcl {
    return create(MethodAclSchema, {
        rule: {
            case: "check",
            value: {
                permission: rule.permission ?? "view",
                refField: rule.refField ?? "task",
                objectTypes: rule.objectTypes ?? ["task"],
            },
        },
    });
}

/** A service whose only method carries `connectum.auth.v1` `public`, built from a descriptor in memory. */
function publicMethodService() {
    const options = create(MethodOptionsSchema);
    setExtension(options, method_auth, create(MethodAuthSchema, { public: true }));
    const dependencies = new Map(
        [file_google_protobuf_empty, file_google_protobuf_descriptor, file_connectum_auth_v1_options].map((file) => [
            file.proto.name,
            file.proto,
        ]),
    );
    const registry = createFileRegistry(
        create(FileDescriptorProtoSchema, {
            name: "probe/public.proto",
            package: "probe",
            syntax: "proto3",
            dependency: ["google/protobuf/empty.proto", "connectum/auth/v1/options.proto"],
            service: [
                {
                    name: "PublicProbe",
                    method: [
                        {
                            name: "Ping",
                            inputType: ".google.protobuf.Empty",
                            outputType: ".google.protobuf.Empty",
                            options,
                        },
                    ],
                },
            ],
        }),
        (name) => dependencies.get(name),
    );
    const service = registry.getService("probe.PublicProbe");
    assert.ok(service !== undefined, "the in-memory probe service must exist");
    return service;
}

describe("assertAclDeclared", () => {
    it("accepts every real business service of the contract", () => {
        assertAclDeclared(BUSINESS_SERVICES);
    });

    it("accepts a method that is marked public and has no acl rule", () => {
        assertAclDeclared([publicMethodService()]);
    });

    it("refuses a method that has neither an acl rule nor public, and names it", () => {
        assert.throws(
            () => assertAclDeclared([TaskService], readerWith({ "TaskService/GetTask": null })),
            (error: Error) =>
                error.message.includes("taskboard.v1.TaskService/GetTask") && error.message.includes("neither"),
        );
    });

    it("refuses a method_acl that sets no rule", () => {
        assert.throws(
            () => assertAclDeclared([TaskService], readerWith({ "TaskService/GetTask": create(MethodAclSchema) })),
            /TaskService\/GetTask/,
        );
    });

    it("refuses authenticated_only set to false", () => {
        const off = create(MethodAclSchema, { rule: { case: "authenticatedOnly", value: false } });
        assert.throws(
            () => assertAclDeclared([TaskService], readerWith({ "TaskService/ListAccessibleTasks": off })),
            (error: Error) =>
                error.message.includes("ListAccessibleTasks") && error.message.includes("authenticated_only"),
        );
    });

    it("refuses a check rule with no object_types", () => {
        assert.throws(
            () =>
                assertAclDeclared([TaskService], readerWith({ "TaskService/GetTask": checkRule({ objectTypes: [] }) })),
            (error: Error) => error.message.includes("GetTask") && error.message.includes("object_types"),
        );
    });

    it("refuses an object type the schema does not know", () => {
        assert.throws(
            () =>
                assertAclDeclared(
                    [TaskService],
                    readerWith({ "TaskService/GetTask": checkRule({ objectTypes: ["tsk"] }) }),
                ),
            /"tsk"/,
        );
    });

    it("refuses a ref_field that is not a field of the request", () => {
        assert.throws(
            () =>
                assertAclDeclared(
                    [TaskService],
                    readerWith({ "TaskService/GetTask": checkRule({ refField: "missing" }) }),
                ),
            (error: Error) => error.message.includes("GetTask") && error.message.includes('"missing"'),
        );
    });

    it("refuses a ref_field that is not an ObjectRef", () => {
        assert.throws(
            () =>
                assertAclDeclared(
                    [TaskService],
                    readerWith({ "TaskService/CreateTask": checkRule({ refField: "title" }) }),
                ),
            (error: Error) => error.message.includes("CreateTask") && error.message.includes('"title"'),
        );
    });

    it("refuses a check rule on a server-streaming method", () => {
        const stream = PermissionsService.method.lookupResources;
        assert.equal(stream.methodKind, "server_streaming");
        const forced = () => checkRule({});
        assert.throws(
            () => assertAclDeclared([PermissionsService], forced),
            /LookupResources has a check rule on a server_streaming/,
        );
    });

    it("refuses a check rule on a client-streaming method", () => {
        const stream = PermissionsService.method.importBulkRelationships;
        assert.equal(stream.methodKind, "client_streaming");
        const forced = () => checkRule({});
        assert.throws(
            () => assertAclDeclared([PermissionsService], forced),
            /ImportBulkRelationships has a check rule on a client_streaming/,
        );
    });

    it("lists every offending method in one error", () => {
        assert.throws(
            () =>
                assertAclDeclared(
                    [TaskService],
                    readerWith({ "TaskService/GetTask": null, "TaskService/Assign": null }),
                ),
            (error: Error) => error.message.includes("GetTask") && error.message.includes("Assign"),
        );
    });
});

describe("createAclInterceptor", () => {
    it("refuses to be built over a service set with an undeclared method", () => {
        const { spicedb } = fakeSpiceDb(() => "yes");
        assert.throws(
            () =>
                createAclInterceptor({
                    spicedb,
                    services: [TaskService],
                    readAcl: readerWith({ "TaskService/GetTask": null }),
                }),
            /TaskService\/GetTask/,
        );
    });

    describe("identity", () => {
        it("answers UNAUTHENTICATED to a check rule when there is no auth context, without asking SpiceDB", async () => {
            const { spicedb, checks } = fakeSpiceDb(() => "yes");
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            const code = await codeOf(tasks.getTask({ task: ref(ObjectType.TASK, "t1") }));
            assert.equal(code, Code.Unauthenticated);
            assert.equal(checks.length, 0);
            assert.deepEqual(reached.calls, []);
        });

        it("answers UNAUTHENTICATED to an authenticated_only method when there is no auth context", async () => {
            const { spicedb } = fakeSpiceDb(() => "yes");
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            assert.equal(await codeOf(tasks.listAccessibleTasks({})), Code.Unauthenticated);
            assert.deepEqual(reached.calls, []);
        });

        for (const subject of ["has space", "a@b.example", "ünï", ""]) {
            it(`answers UNAUTHENTICATED when the token subject "${subject}" cannot be a SpiceDB id, without asking SpiceDB`, async () => {
                const { spicedb, checks } = fakeSpiceDb(() => "yes");
                const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
                const stranger = createMockAuthContext({ subject });
                const checkCode = await codeOf(
                    withAuthContext(stranger, () => tasks.getTask({ task: ref(ObjectType.TASK, "t1") })),
                );
                const listCode = await codeOf(withAuthContext(stranger, () => tasks.listAccessibleTasks({})));
                assert.equal(checkCode, Code.Unauthenticated);
                assert.equal(listCode, Code.Unauthenticated);
                assert.equal(checks.length, 0);
                assert.deepEqual(reached.calls, []);
            });
        }

        it("rejects an unusable subject before an authenticated_only write reaches the handler or SpiceDB", async () => {
            const { spicedb, checks } = fakeSpiceDb(() => "yes");
            const { organizations, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            const createOrganization = () => organizations.createOrganization({ name: "Team" });
            const stranger = createMockAuthContext({ subject: "invalid@example.org" });
            assert.equal(await codeOf(withAuthContext(stranger, createOrganization)), Code.Unauthenticated);
            assert.deepEqual(reached.calls, []);
            await as(createOrganization);
            assert.deepEqual(reached.calls, ["createOrganization"]);
            assert.deepEqual(checks, []);
        });

        it("lets an authenticated_only method through without any SpiceDB call", async () => {
            const { spicedb, checks } = fakeSpiceDb(() => "no");
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            await as(() => tasks.listAccessibleTasks({}));
            assert.deepEqual(reached.calls, ["listAccessibleTasks"]);
            assert.equal(checks.length, 0);
        });
    });

    describe("the object the request names", () => {
        const cases: ReadonlyArray<{ name: string; call: (c: ReturnType<typeof app>) => Promise<unknown> }> = [
            { name: "an unset ObjectRef", call: (c) => c.tasks.getTask({}) },
            { name: "an unspecified type", call: (c) => c.tasks.getTask({ task: ref(ObjectType.UNSPECIFIED, "t1") }) },
            { name: "an empty id", call: (c) => c.tasks.getTask({ task: ref(ObjectType.TASK, "") }) },
            {
                name: "an id outside the object id alphabet",
                call: (c) => c.tasks.getTask({ task: ref(ObjectType.TASK, "t 1") }),
            },
            { name: "a wildcard id", call: (c) => c.tasks.getTask({ task: ref(ObjectType.TASK, "*") }) },
            {
                // SpiceDB refuses an object id over 1024 bytes; without this bound the call
                // would reach it and come back as INTERNAL.
                name: "an id one byte over SpiceDB's 1024-byte limit",
                call: (c) => c.tasks.getTask({ task: ref(ObjectType.TASK, "a".repeat(1025)) }),
            },
            {
                name: "a task where only a project is allowed",
                call: (c) => c.projects.getProject({ project: ref(ObjectType.TASK, "t1") }),
            },
            {
                name: "an organization where a task or project is allowed",
                call: (c) => c.tasks.createTask({ parent: ref(ObjectType.ORGANIZATION, "o1") }),
            },
        ];
        for (const { name, call } of cases) {
            it(`answers INVALID_ARGUMENT to ${name} before asking SpiceDB`, async () => {
                const { spicedb, checks } = fakeSpiceDb(() => "yes");
                const client = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
                assert.equal(await as(() => codeOf(call(client))), Code.InvalidArgument);
                assert.equal(checks.length, 0);
                assert.deepEqual(client.reached.calls, []);
            });
        }

        it("accepts an id of exactly 1024 bytes and asks SpiceDB about it", async () => {
            const { spicedb, checks } = fakeSpiceDb(() => "yes");
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            await as(() => tasks.getTask({ task: ref(ObjectType.TASK, "a".repeat(1024)) }));
            assert.deepEqual(reached.calls, ["getTask"]);
            assert.equal(checks.length, 1);
        });

        it("accepts either a project or a task as the parent of a new task", async () => {
            const { spicedb, checks } = fakeSpiceDb(() => "yes");
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            await as(() => tasks.createTask({ parent: ref(ObjectType.PROJECT, "p1") }));
            await as(() => tasks.createTask({ parent: ref(ObjectType.TASK, "t1") }));
            assert.deepEqual(reached.calls, ["createTask", "createTask"]);
            assert.deepEqual(
                checks.map((check) => `${check.resource.type}:${check.resource.id}#${check.permission}`),
                ["project:p1#create_child", "task:t1#create_child"],
            );
        });
    });

    describe("the decision", () => {
        it("runs the handler after one fully consistent Check of the declared permission for the caller", async () => {
            const { spicedb, checks } = fakeSpiceDb(() => "yes");
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            await as(() => tasks.getTask({ task: ref(ObjectType.TASK, "t1") }));
            assert.deepEqual(reached.calls, ["getTask"]);
            assert.deepEqual(checks, [
                {
                    resource: { type: "task", id: "t1" },
                    permission: "view",
                    subject: { type: "user", id: "alice-sub" },
                    fullyConsistent: true,
                },
            ]);
        });

        it("answers PERMISSION_DENIED when the permission is missing but view is held", async () => {
            const { spicedb, checks } = fakeSpiceDb((check) => (check.permission === "view" ? "yes" : "no"));
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            const code = await as(() => codeOf(tasks.createTask({ parent: ref(ObjectType.TASK, "t1") })));
            assert.equal(code, Code.PermissionDenied);
            assert.deepEqual(
                checks.map((check) => check.permission),
                ["create_child", "view"],
            );
            assert.deepEqual(reached.calls, []);
        });

        it("answers NOT_FOUND when the permission is missing and view is missing too", async () => {
            const { spicedb } = fakeSpiceDb(() => "no");
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            const code = await as(() => codeOf(tasks.createTask({ parent: ref(ObjectType.TASK, "t1") })));
            assert.equal(code, Code.NotFound);
            assert.deepEqual(reached.calls, []);
        });

        it("answers NOT_FOUND after one Check when the missing permission is view itself", async () => {
            const { spicedb, checks } = fakeSpiceDb(() => "no");
            const { tasks } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            const code = await as(() => codeOf(tasks.getTask({ task: ref(ObjectType.TASK, "t1") })));
            assert.equal(code, Code.NotFound);
            assert.equal(checks.length, 1);
        });

        it("tells an organization member who is not an admin PERMISSION_DENIED, using membership as the right to see", async () => {
            const { spicedb, checks } = fakeSpiceDb((check) => (check.permission === "is_member" ? "yes" : "no"));
            const { organizations } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            const code = await as(() =>
                codeOf(organizations.addMember({ organization: ref(ObjectType.ORGANIZATION, "o1") })),
            );
            assert.equal(code, Code.PermissionDenied);
            assert.deepEqual(
                checks.map((check) => check.permission),
                ["is_admin", "is_member"],
            );
        });

        it("tells a stranger to an organization NOT_FOUND", async () => {
            const { spicedb } = fakeSpiceDb(() => "no");
            const { organizations } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            const code = await as(() =>
                codeOf(organizations.addMember({ organization: ref(ObjectType.ORGANIZATION, "o1") })),
            );
            assert.equal(code, Code.NotFound);
        });
    });

    describe("a SpiceDB that fails", () => {
        it("answers UNAVAILABLE when SpiceDB is unreachable", async () => {
            const { spicedb } = fakeSpiceDb(() => new ConnectError("connection refused", Code.Unavailable));
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            assert.equal(await as(() => codeOf(tasks.getTask({ task: ref(ObjectType.TASK, "t1") }))), Code.Unavailable);
            assert.deepEqual(reached.calls, []);
        });

        it("answers UNAVAILABLE when SpiceDB misses the deadline", async () => {
            const { spicedb } = fakeSpiceDb(() => new Promise((resolve) => setTimeout(() => resolve("yes"), 500)), 20);
            const { tasks, reached } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            assert.equal(await as(() => codeOf(tasks.getTask({ task: ref(ObjectType.TASK, "t1") }))), Code.Unavailable);
            assert.deepEqual(reached.calls, []);
        });

        it("answers UNAVAILABLE when only the follow-up view check fails", async () => {
            const { spicedb } = fakeSpiceDb((check) =>
                check.permission === "view" ? new ConnectError("down", Code.Unavailable) : "no",
            );
            const { tasks } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            assert.equal(
                await as(() => codeOf(tasks.createTask({ parent: ref(ObjectType.TASK, "t1") }))),
                Code.Unavailable,
            );
        });

        it("answers INTERNAL, not a caller-facing code, when SpiceDB rejects the question itself", async () => {
            const { spicedb } = fakeSpiceDb(() => new ConnectError("unknown permission", Code.FailedPrecondition));
            const { tasks } = app(createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }));
            assert.equal(await as(() => codeOf(tasks.getTask({ task: ref(ObjectType.TASK, "t1") }))), Code.Internal);
        });
    });

    it("passes the handler's own error to the caller unchanged", async () => {
        const { spicedb } = fakeSpiceDb(() => "yes");
        const { tasks } = app(
            createAclInterceptor({ spicedb, services: BUSINESS_SERVICES }),
            new ConnectError("already there", Code.AlreadyExists),
        );
        assert.equal(await as(() => codeOf(tasks.getTask({ task: ref(ObjectType.TASK, "t1") }))), Code.AlreadyExists);
    });

    it("reads the option of a method once, however many calls follow", async () => {
        const counter = { reads: [] as string[] };
        const { spicedb } = fakeSpiceDb(() => "yes");
        const { tasks } = app(
            createAclInterceptor({ spicedb, services: BUSINESS_SERVICES, readAcl: readerWith({}, counter) }),
        );
        const readsAfterConstruction = counter.reads.filter((key) => key === "TaskService/GetTask").length;
        for (let i = 0; i < 5; i++) {
            await as(() => tasks.getTask({ task: ref(ObjectType.TASK, "t1") }));
        }
        const readsByCalls =
            counter.reads.filter((key) => key === "TaskService/GetTask").length - readsAfterConstruction;
        assert.equal(readsByCalls, 1);
    });
});
