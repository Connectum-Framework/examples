/**
 * TeamService: named groups of an organization's members.
 *
 * The team row (id, name, organization) lives in Postgres. Its link to the
 * organization and its members are SpiceDB relationships, because a grant to a
 * team is resolved by SpiceDB through `team#member`.
 *
 * @module services/teamService
 */

import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { ServiceDefinition } from "@connectum/core";
import { defineService } from "@connectum/core";
import { and, asc, eq } from "drizzle-orm";
import { CreateTeamResponseSchema, ListTeamsResponseSchema, TeamService } from "#gen/taskboard/v1/team_service_pb.ts";
import type { Db } from "../db/client.ts";
import { teams } from "../db/schema.ts";
import type { SpiceDb } from "../spicedb/client.ts";
import { userSubject } from "../spicedb/client.ts";
import { Permission, Relation, SchemaType } from "../spicedb/names.ts";
import { refId, requireText, requireUserId, requireUuid, toTeam } from "./common.ts";

/** What the service needs from the outside world. */
export interface TeamServiceDeps {
    readonly db: Db;
    readonly spicedb: SpiceDb;
}

export function createTeamService(deps: TeamServiceDeps): ServiceDefinition {
    const { db, spicedb } = deps;

    /** The team's id once it is proven to belong to the organization; `NOT_FOUND` otherwise. */
    async function teamOf(organizationId: string, teamId: string): Promise<string> {
        const id = requireUuid(teamId, "team_id");
        const [row] = await db
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.id, id), eq(teams.organizationId, organizationId)))
            .limit(1);
        if (row === undefined) {
            throw new ConnectError("team not found in this organization", Code.NotFound);
        }
        return row.id;
    }

    return defineService(TeamService, {
        async createTeam(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            const name = requireText(req.name, "name");
            const id = randomUUID();
            const row = await db.transaction(async (tx) => {
                const [inserted] = await tx.insert(teams).values({ id, organizationId, name }).returning();
                await spicedb.writeRelationships([
                    {
                        operation: "touch",
                        resource: { type: SchemaType.team, id },
                        relation: Relation.organization,
                        subject: { type: SchemaType.organization, id: organizationId },
                    },
                ]);
                return inserted;
            });
            if (row === undefined) {
                throw new ConnectError("team was not stored", Code.Internal);
            }
            return create(CreateTeamResponseSchema, { team: toTeam(row) });
        },

        async addTeamMember(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            const teamId = await teamOf(organizationId, req.teamId);
            const userId = requireUserId(req.userId, "user_id");
            // A team of this organization may only hold this organization's members.
            const member = await spicedb.check({
                resource: { type: SchemaType.organization, id: organizationId },
                permission: Permission.isMember,
                subject: userSubject(userId),
            });
            if (!member) {
                throw new ConnectError("the user is not a member of this organization", Code.FailedPrecondition);
            }
            await spicedb.writeRelationships([
                {
                    operation: "touch",
                    resource: { type: SchemaType.team, id: teamId },
                    relation: Relation.member,
                    subject: userSubject(userId),
                },
            ]);
            return {};
        },

        async removeTeamMember(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            const teamId = await teamOf(organizationId, req.teamId);
            const userId = requireUserId(req.userId, "user_id");
            await spicedb.writeRelationships([
                {
                    operation: "delete",
                    resource: { type: SchemaType.team, id: teamId },
                    relation: Relation.member,
                    subject: userSubject(userId),
                },
            ]);
            return {};
        },

        async listTeams(req) {
            const organizationId = refId(req.organization, SchemaType.organization, "organization");
            const rows = await db
                .select()
                .from(teams)
                .where(eq(teams.organizationId, organizationId))
                .orderBy(asc(teams.name), asc(teams.id));
            return create(ListTeamsResponseSchema, { teams: rows.map(toTeam) });
        },
    });
}
