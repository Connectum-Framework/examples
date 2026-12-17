/**
 * Names the access schema (`spicedb/schema.zed`) defines. Every other module
 * takes types, relations and permissions from here, so a rename in the schema
 * has one place to follow.
 *
 * @module spicedb/names
 */

/** Object types of the access schema. */
export const SchemaType = {
    user: "user",
    organization: "organization",
    team: "team",
    project: "project",
    task: "task",
} as const;

export type SchemaType = (typeof SchemaType)[keyof typeof SchemaType];

/** Relations the service writes or reads directly; grant relations live in `acl/levels.ts`. */
export const Relation = {
    owner: "owner",
    admin: "admin",
    member: "member",
    organization: "organization",
    parent: "parent",
} as const;

export type Relation = (typeof Relation)[keyof typeof Relation];

/** Permissions the service asks about; the proto contract names the same strings. */
export const Permission = {
    view: "view",
    work: "work",
    createChild: "create_child",
    full: "full",
    fullNested: "full_nested",
    isAdmin: "is_admin",
    isMember: "is_member",
} as const;

export type Permission = (typeof Permission)[keyof typeof Permission];

/** Name of the member relation of a team when a team is the subject of a grant. */
export const TEAM_MEMBER_SUBJECT_RELATION = Relation.member;

/**
 * SpiceDB's object id alphabet (`authzed/api` `core.proto`, without the `*`
 * wildcard). Anything else is refused by the backend, so ids that come from a
 * request or a token are checked against it before they are sent.
 */
const OBJECT_ID_PATTERN = /^[a-zA-Z0-9/_|\-=+]+$/;

/**
 * The same proto field carries `max_bytes: 1024`. The alphabet is ASCII, so the
 * string length is the byte length.
 */
const OBJECT_ID_MAX_LENGTH = 1024;

/** True when `id` can be used as a SpiceDB object id. */
export function isValidObjectId(id: string): boolean {
    return id.length <= OBJECT_ID_MAX_LENGTH && OBJECT_ID_PATTERN.test(id);
}
