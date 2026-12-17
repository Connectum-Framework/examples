/**
 * Mapping between the API's grant vocabulary and SpiceDB relation names.
 *
 * The API speaks in a level (READ, WORK, FULL) and two flags
 * (`canAddChildren`, `includeNested`). The access schema stores each valid
 * combination as exactly one relation on the object. This module is the only
 * place that knows the correspondence, in both directions: a grant becomes a
 * relation name on write, and a stored relation becomes a grant when grants
 * are listed.
 *
 * @module acl/levels
 */

import { Code, ConnectError } from "@connectrpc/connect";
import { AccessLevel } from "#gen/taskboard/v1/common_pb.ts";

/** A grant as the API describes it, minus who receives it. */
export interface GrantLevel {
    level: AccessLevel;
    /** Valid only with `AccessLevel.WORK`. */
    canAddChildren: boolean;
    /** The grant reaches every descendant, not the object alone. */
    includeNested: boolean;
}

/** Suffix that turns a local relation into its subtree-wide twin. */
const NESTED_SUFFIX = "_tree";

/** The four local relations; each has a `_tree` twin in the schema. */
const LOCAL_RELATION_TO_GRANT: ReadonlyMap<string, Omit<GrantLevel, "includeNested">> = new Map([
    ["viewer", { level: AccessLevel.READ, canAddChildren: false }],
    ["worker", { level: AccessLevel.WORK, canAddChildren: false }],
    ["worker_plus", { level: AccessLevel.WORK, canAddChildren: true }],
    ["editor", { level: AccessLevel.FULL, canAddChildren: false }],
]);

/**
 * Returns the relation name that stores a grant.
 *
 * @throws ConnectError `INVALID_ARGUMENT` for an unspecified or unknown level,
 *         and for `canAddChildren` combined with anything but WORK: READ cannot
 *         create children, and FULL already can.
 */
export function relationForGrant(grant: GrantLevel): string {
    let local: string;
    switch (grant.level) {
        case AccessLevel.READ:
            local = "viewer";
            break;
        case AccessLevel.WORK:
            local = grant.canAddChildren ? "worker_plus" : "worker";
            break;
        case AccessLevel.FULL:
            local = "editor";
            break;
        default:
            throw new ConnectError("access level must be READ, WORK or FULL", Code.InvalidArgument);
    }
    if (grant.canAddChildren && grant.level !== AccessLevel.WORK) {
        throw new ConnectError(
            "can_add_children is valid only with the WORK level: READ cannot create children and FULL always can",
            Code.InvalidArgument,
        );
    }
    return grant.includeNested ? `${local}${NESTED_SUFFIX}` : local;
}

/**
 * Returns the grant a stored relation represents.
 *
 * @throws ConnectError `INTERNAL` when the relation is not one of the eight a
 *         grant can produce. That means the store holds something this service
 *         never wrote, so it is a server-side fault and not a caller mistake.
 */
export function grantForRelation(relation: string): GrantLevel {
    const includeNested = relation.endsWith(NESTED_SUFFIX);
    const local = includeNested ? relation.slice(0, -NESTED_SUFFIX.length) : relation;
    const base = LOCAL_RELATION_TO_GRANT.get(local);
    if (base === undefined) {
        throw new ConnectError(`relation "${relation}" is not a grant relation`, Code.Internal);
    }
    return { ...base, includeNested };
}
