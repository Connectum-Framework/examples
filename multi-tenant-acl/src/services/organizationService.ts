/**
 * OrganizationService: tenants and their members.
 *
 * The organization row lives in Postgres; membership and the admin role are
 * SpiceDB relationships, so "who belongs here" has one home. `ListMyOrganizations`
 * asks SpiceDB which organizations the caller belongs to and then loads the rows.
 *
 * @module services/organizationService
 */

import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ServiceDefinition } from "@connectum/core";
import { defineService } from "@connectum/core";
import { inArray } from "drizzle-orm";
import {
    CreateOrganizationResponseSchema,
    ListMembersResponseSchema,
    ListMyOrganizationsResponseSchema,
    MemberSchema,
    OrganizationRole,
    OrganizationService,
} from "#gen/taskboard/v1/organization_service_pb.ts";
import { assertNotOrganizationOwner } from "../acl/rules.ts";
import type { Db } from "../db/client.ts";
import { organizations } from "../db/schema.ts";
import type { SpiceDb } from "../spicedb/client.ts";
import { userSubject } from "../spicedb/client.ts";
import { Permission, Relation, SchemaType } from "../spicedb/names.ts";
import { callerSubject, isUuid, refId, requireText, requireUserId, toOrganization } from "./common.ts";

/** What the service needs from the outside world. */
export interface OrganizationServiceDeps {
    readonly db: Db;
    readonly spicedb: SpiceDb;
}

/**
 * Relation that stores an assignable role, and the other one a role change must clear.
 * The owner role is not assignable: the owner is whoever created the organization.
 */
function relationsFor(role: OrganizationRole): { set: Relation; clear: Relation } {
    switch (role) {
        case OrganizationRole.MEMBER:
            return { set: Relation.member, clear: Relation.admin };
        case OrganizationRole.ADMIN:
            return { set: Relation.admin, clear: Relation.member };
        default:
            throw new ConnectError("role must be MEMBER or ADMIN", Code.InvalidArgument);
    }
}

/** Standing of each stored relation; a user with several relations is reported with the highest. */
const ROLE_RANK: ReadonlyMap<string, { role: OrganizationRole; rank: number }> = new Map([
    [Relation.owner, { role: OrganizationRole.OWNER, rank: 3 }],
    [Relation.admin, { role: OrganizationRole.ADMIN, rank: 2 }],
    [Relation.member, { role: OrganizationRole.MEMBER, rank: 1 }],
]);

export function createOrganizationService(deps: OrganizationServiceDeps): ServiceDefinition {
    const { db, spicedb } = deps;

    return defineService(OrganizationService, {
        async createOrganization(req) {
            const name = requireText(req.name, "name");
            const id = randomUUID();
            const caller = callerSubject();

            // The SpiceDB write happens before the commit: if it fails the row is rolled back, so
            // an organization never exists without an owner. If the commit itself fails after the
            // write, the owner relationship points at an id that has no row and grants nothing
            // readable.
            const row = await db.transaction(async (tx) => {
                const [inserted] = await tx.insert(organizations).values({ id, name }).returning();
                await spicedb.writeRelationships([
                    {
                        operation: "touch",
                        resource: { type: SchemaType.organization, id },
                        relation: Relation.owner,
                        subject: userSubject(caller),
                    },
                ]);
                return inserted;
            });
            if (row === undefined) {
                throw new ConnectError("organization was not stored", Code.Internal);
            }
            return create(CreateOrganizationResponseSchema, { organization: toOrganization(row) });
        },

        async listMyOrganizations() {
            const ids = (
                await spicedb.lookupResources({
                    resourceType: SchemaType.organization,
                    permission: Permission.isMember,
                    subject: userSubject(callerSubject()),
                })
            ).filter(isUuid);
            const rows =
                ids.length === 0 ? [] : await db.select().from(organizations).where(inArray(organizations.id, ids));
            rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
            return create(ListMyOrganizationsResponseSchema, { organizations: rows.map(toOrganization) });
        },

        async addMember(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            const userId = requireUserId(req.userId, "user_id");
            const { set, clear } = relationsFor(req.role);
            // A role change aimed at the owner is refused after the role itself is validated, so a
            // request that is wrong in both ways reports the argument first.
            await assertNotOrganizationOwner(spicedb, organizationId, userId);
            const resource = { type: SchemaType.organization, id: organizationId };
            const subject = userSubject(userId);
            // One write: the new role is stored and the other one removed together, so a user is
            // never briefly both, and repeating the call changes nothing.
            await spicedb.writeRelationships([
                { operation: "touch", resource, relation: set, subject },
                { operation: "delete", resource, relation: clear, subject },
            ]);
            return {};
        },

        async removeMember(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            const userId = requireUserId(req.userId, "user_id");
            await assertNotOrganizationOwner(spicedb, organizationId, userId);
            const resource = { type: SchemaType.organization, id: organizationId };
            const subject = userSubject(userId);
            // Team memberships and grants are left alone on purpose: the access model intersects
            // every permission with organization membership, so they stop working at once, and
            // they work again if the user is added back.
            await spicedb.writeRelationships([
                { operation: "delete", resource, relation: Relation.member, subject },
                { operation: "delete", resource, relation: Relation.admin, subject },
            ]);
            return {};
        },

        async listMembers(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            const stored = await spicedb.readRelationships({
                resourceType: SchemaType.organization,
                resourceId: organizationId,
                subjectType: SchemaType.user,
            });
            const roles = new Map<string, { role: OrganizationRole; rank: number }>();
            for (const rel of stored) {
                const standing = ROLE_RANK.get(rel.relation);
                const known = roles.get(rel.subject.id);
                if (standing !== undefined && (known === undefined || standing.rank > known.rank)) {
                    roles.set(rel.subject.id, standing);
                }
            }
            const members = [...roles]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([userId, { role }]) => create(MemberSchema, { userId, role }));
            return create(ListMembersResponseSchema, { members });
        },
    });
}
