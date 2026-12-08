/**
 * Object-level access control driven by the proto contract.
 *
 * Each RPC declares its rule with the `acl.v1.method_acl` option. This
 * interceptor reads the rule, takes the object the request names, asks SpiceDB
 * whether the caller holds the declared permission on it, and only then lets the
 * handler run. {@link assertAclDeclared} makes the contract fail closed: a method
 * that declares nothing, or declares something the interceptor cannot enforce,
 * stops the server from being built.
 *
 * @module acl/aclInterceptor
 */

import type { DescMethod, DescService } from "@bufbuild/protobuf";
import { getOption, hasOption } from "@bufbuild/protobuf";
import { reflect } from "@bufbuild/protobuf/reflect";
import type { Interceptor } from "@connectrpc/connect";
import { Code, ConnectError } from "@connectrpc/connect";
import { getAuthContext } from "@connectum/auth";
import { resolveMethodAuth } from "@connectum/auth/proto";
import type { MethodAcl } from "#gen/acl/v1/options_pb.ts";
import { method_acl } from "#gen/acl/v1/options_pb.ts";
import type { ObjectRef } from "#gen/taskboard/v1/common_pb.ts";
import { ObjectRefSchema } from "#gen/taskboard/v1/common_pb.ts";
import type { CheckItem, SpiceDb } from "../spicedb/client.ts";
import { userSubject } from "../spicedb/client.ts";
import { backendError } from "../spicedb/errors.ts";
import type { SchemaType } from "../spicedb/names.ts";
import { isValidObjectId } from "../spicedb/names.ts";
import { REFERENCEABLE_TYPES, schemaTypeOf, visibilityPermission } from "./objectTypes.ts";

/** Reads the `method_acl` option of a method; `undefined` when the method has none. */
export type AclReader = (method: DescMethod) => MethodAcl | undefined;

/** Default reader: the option as the descriptor carries it. */
export const readMethodAcl: AclReader = (method) =>
    hasOption(method, method_acl) ? getOption(method, method_acl) : undefined;

/** Reasons one method fails the declaration check, empty when the method is fine. */
function declarationProblems(method: DescMethod, read: AclReader): string[] {
    const acl = read(method);
    if (acl === undefined || acl.rule.case === undefined) {
        return resolveMethodAuth(method).public
            ? []
            : ["declares neither acl.v1.method_acl nor connectum.auth.v1 public, so nothing guards it"];
    }

    if (acl.rule.case === "authenticatedOnly") {
        return acl.rule.value ? [] : ["sets authenticated_only to false, which declares no rule"];
    }

    const { permission, refField, objectTypes } = acl.rule.value;
    const problems: string[] = [];
    if (method.methodKind !== "unary") {
        problems.push(
            `has a check rule on a ${method.methodKind} RPC; a streaming request has no single message to read the object from, use authenticated_only and filter in the handler`,
        );
    }
    if (permission === "") {
        problems.push("has a check rule with an empty permission");
    }
    if (objectTypes.length === 0) {
        problems.push("has a check rule with no object_types, so the object's type is not bound");
    }
    for (const type of objectTypes) {
        if (!REFERENCEABLE_TYPES.has(type)) {
            problems.push(`lists object_types "${type}", which is not one of ${[...REFERENCEABLE_TYPES].join(", ")}`);
        }
    }
    const field = method.input.fields.find((candidate) => candidate.name === refField);
    if (field === undefined) {
        problems.push(`names ref_field "${refField}", which is not a field of ${method.input.typeName}`);
    } else if (field.fieldKind !== "message" || field.message.typeName !== ObjectRefSchema.typeName) {
        problems.push(`names ref_field "${refField}", which is not a single ${ObjectRefSchema.typeName}`);
    }
    return problems;
}

/**
 * Refuses a service set in which any method lacks an enforceable access rule.
 *
 * A method passes when it carries a `check` rule the interceptor can enforce,
 * `authenticated_only: true`, or `connectum.auth.v1` `public`. Every failure is
 * listed with the method it belongs to, so one run shows the whole list.
 *
 * @throws Error naming each offending method and why.
 */
export function assertAclDeclared(services: readonly DescService[], read: AclReader = readMethodAcl): void {
    const failures: string[] = [];
    for (const service of services) {
        for (const method of service.methods) {
            for (const problem of declarationProblems(method, read)) {
                failures.push(`${service.typeName}/${method.name} ${problem}`);
            }
        }
    }
    if (failures.length > 0) {
        throw new Error(`access rules are not enforceable:\n- ${failures.join("\n- ")}`);
    }
}

/** What the interceptor does for one method, derived once from the option. */
type Rule =
    | { readonly kind: "authenticated" }
    | {
          readonly kind: "check";
          readonly permission: string;
          readonly refField: string;
          readonly objectTypes: ReadonlySet<string>;
      };

function toRule(acl: MethodAcl | undefined): Rule | undefined {
    if (acl === undefined) {
        return undefined;
    }
    if (acl.rule.case === "authenticatedOnly") {
        return { kind: "authenticated" };
    }
    if (acl.rule.case === "check") {
        const { permission, refField, objectTypes } = acl.rule.value;
        return { kind: "check", permission, refField, objectTypes: new Set(objectTypes) };
    }
    return undefined;
}

/** The ObjectRef the request carries in `refField`; `INVALID_ARGUMENT` when it cannot name an object. */
function readObjectRef(method: DescMethod, message: unknown, refField: string): ObjectRef {
    const field = method.input.fields.find((candidate) => candidate.name === refField);
    if (field === undefined) {
        // assertAclDeclared rejects this at construction; reaching it means the check was bypassed.
        throw new ConnectError(`${method.input.typeName} has no field ${refField}`, Code.Internal);
    }
    const request = reflect(method.input, message as Parameters<typeof reflect>[1]);
    if (!request.isSet(field)) {
        throw new ConnectError(`${refField} is required`, Code.InvalidArgument);
    }
    const ref = request.get(field);
    return (ref as unknown as { message: ObjectRef }).message;
}

/** Settings of {@link createAclInterceptor}. */
export interface AclInterceptorOptions {
    readonly spicedb: SpiceDb;
    /** The business services the contract covers; construction fails when any method lacks an enforceable rule. */
    readonly services: readonly DescService[];
    /** Replaces how the option is read; the default reads the descriptor. */
    readonly readAcl?: AclReader;
}

/**
 * Builds the interceptor that enforces `acl.v1.method_acl`.
 *
 * Answers, in the order the interceptor reaches them:
 * - `UNAUTHENTICATED`: no auth context, or a token subject that cannot be a
 *   SpiceDB object id, so no subject to ask about;
 * - `INVALID_ARGUMENT`: the ObjectRef is unset, has an empty or malformed id, or
 *   a type the method's `object_types` does not allow;
 * - `NOT_FOUND`: the caller lacks the permission and cannot see the object, which
 *   is also what a missing object looks like;
 * - `PERMISSION_DENIED`: the caller sees the object but lacks the permission;
 * - `UNAVAILABLE`: SpiceDB did not answer in time or at all (fail closed).
 *
 * Methods without a rule (public ones, health, reflection) pass through
 * untouched; the construction check has already proved the business services
 * carry one.
 *
 * @throws Error when {@link assertAclDeclared} fails for `services`.
 */
export function createAclInterceptor(options: AclInterceptorOptions): Interceptor {
    const read = options.readAcl ?? readMethodAcl;
    assertAclDeclared(options.services, read);

    // A method descriptor is a singleton, so each option is read once.
    const rules = new WeakMap<DescMethod, Rule | null>();
    const ruleOf = (method: DescMethod): Rule | undefined => {
        let rule = rules.get(method);
        if (rule === undefined) {
            rule = toRule(read(method)) ?? null;
            rules.set(method, rule);
        }
        return rule ?? undefined;
    };

    return (next) => async (req) => {
        const rule = ruleOf(req.method);
        if (rule === undefined) {
            return next(req);
        }

        const auth = getAuthContext();
        if (auth === undefined) {
            throw new ConnectError("authentication is required", Code.Unauthenticated);
        }
        // The subject becomes a SpiceDB object id in every check and write. A token whose
        // subject cannot be one is an unusable identity, which is an authentication failure
        // and not a server fault; this also covers the rules that skip the permission check.
        if (!isValidObjectId(auth.subject)) {
            throw new ConnectError("token subject cannot be used as an identity", Code.Unauthenticated);
        }
        if (rule.kind === "authenticated") {
            return next(req);
        }
        if (req.stream) {
            // Guarded at construction; a streaming request has no message to read yet.
            throw new ConnectError(`${req.method.name} cannot carry a check rule`, Code.Internal);
        }

        const ref = readObjectRef(req.method, req.message, rule.refField);
        const type = schemaTypeOf(ref.type);
        if (type === undefined || !rule.objectTypes.has(type)) {
            throw new ConnectError(
                `${rule.refField}.type must be one of: ${[...rule.objectTypes].join(", ")}`,
                Code.InvalidArgument,
            );
        }
        if (!isValidObjectId(ref.id)) {
            throw new ConnectError(
                `${rule.refField}.id is empty or contains characters an object id cannot have`,
                Code.InvalidArgument,
            );
        }

        const verdict = await decide(options.spicedb, {
            resource: { type, id: ref.id },
            permission: rule.permission,
            subject: userSubject(auth.subject),
        });
        if (verdict === "allowed") {
            return next(req);
        }
        throw new ConnectError(
            verdict === "denied" ? `missing permission ${rule.permission}` : `${type} not found`,
            verdict === "denied" ? Code.PermissionDenied : Code.NotFound,
        );
    };
}

/**
 * Asks SpiceDB whether the call may proceed.
 *
 * When the caller lacks the permission, whether they learn the object exists
 * depends on their right to see it. A missing object has no relationships, so it
 * answers like an invisible one.
 */
async function decide(spicedb: SpiceDb, item: CheckItem): Promise<"allowed" | "denied" | "hidden"> {
    try {
        if (await spicedb.check(item)) {
            return "allowed";
        }
        const visibility = visibilityPermission(item.resource.type as SchemaType);
        if (item.permission === visibility) {
            return "hidden";
        }
        return (await spicedb.check({ ...item, permission: visibility })) ? "denied" : "hidden";
    } catch (cause) {
        throw backendError(cause);
    }
}
