/**
 * Mapping between the API's `ObjectType` enum and the access schema's type
 * names, and the permission that decides whether a caller may know an object
 * exists.
 *
 * @module acl/objectTypes
 */

import { ObjectType } from "#gen/taskboard/v1/common_pb.ts";
import { Permission, SchemaType } from "../spicedb/names.ts";

const SCHEMA_TYPE_BY_OBJECT_TYPE: ReadonlyMap<ObjectType, SchemaType> = new Map([
    [ObjectType.ORGANIZATION, SchemaType.organization],
    [ObjectType.PROJECT, SchemaType.project],
    [ObjectType.TASK, SchemaType.task],
]);

/** The schema type an API object type names, or `undefined` for UNSPECIFIED and unknown values. */
export function schemaTypeOf(type: ObjectType): SchemaType | undefined {
    return SCHEMA_TYPE_BY_OBJECT_TYPE.get(type);
}

/** Schema types a request may reference, in the spelling the proto contract uses in `object_types`. */
export const REFERENCEABLE_TYPES: ReadonlySet<string> = new Set(SCHEMA_TYPE_BY_OBJECT_TYPE.values());

/**
 * The permission that means "the caller may know this object exists".
 *
 * A caller who fails any other permission is told `NOT_FOUND` when this one
 * fails too and `PERMISSION_DENIED` when it holds. An organization has no
 * `view`; membership is what lets a caller see it.
 */
export function visibilityPermission(type: SchemaType): Permission {
    return type === SchemaType.organization ? Permission.isMember : Permission.view;
}
