/**
 * Postgres schema: what each object is. Who may do what with it lives in
 * SpiceDB, not here; the only access fact mirrored in these tables is the tree
 * shape (`project_id`, `parent_task_id`), which the service needs to walk and
 * delete subtrees and which it also writes to SpiceDB as the `parent` relation.
 *
 * Every parent link cascades on delete, so removing a project or a task removes
 * its whole subtree even if a caller bypasses the service's own subtree delete.
 *
 * @module db/schema
 */

import { type AnyPgColumn, index, pgTable, text, uuid } from "drizzle-orm/pg-core";

/** Task states as stored. A `const` object, not an `enum`, to stay erasable TypeScript. */
export const TaskState = {
    TODO: "todo",
    IN_PROGRESS: "in_progress",
    DONE: "done",
} as const;

export type TaskState = (typeof TaskState)[keyof typeof TaskState];

/** Tenants. Membership is not stored here; it is a SpiceDB relationship. */
export const organizations = pgTable("organizations", {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
});

/** Named groups inside an organization. Their members are SpiceDB relationships. */
export const teams = pgTable(
    "teams",
    {
        id: uuid("id").primaryKey(),
        organizationId: uuid("organization_id")
            .notNull()
            .references(() => organizations.id, { onDelete: "cascade" }),
        name: text("name").notNull(),
    },
    (table) => [index("teams_organization_idx").on(table.organizationId)],
);

/** Roots of task trees. */
export const projects = pgTable(
    "projects",
    {
        id: uuid("id").primaryKey(),
        organizationId: uuid("organization_id")
            .notNull()
            .references(() => organizations.id, { onDelete: "cascade" }),
        name: text("name").notNull(),
        description: text("description").notNull().default(""),
    },
    (table) => [index("projects_organization_idx").on(table.organizationId)],
);

/**
 * Tasks. `project_id` is set on every task of a tree (not only the top level),
 * so "all tasks of a project" needs no recursion. `parent_task_id` is null for a
 * task placed directly under the project.
 */
export const tasks = pgTable(
    "tasks",
    {
        id: uuid("id").primaryKey(),
        organizationId: uuid("organization_id")
            .notNull()
            .references(() => organizations.id, { onDelete: "cascade" }),
        projectId: uuid("project_id")
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        parentTaskId: uuid("parent_task_id").references((): AnyPgColumn => tasks.id, { onDelete: "cascade" }),
        title: text("title").notNull(),
        description: text("description").notNull().default(""),
        status: text("status").$type<TaskState>().notNull().default(TaskState.TODO),
        /** Identity-provider subject of the assignee; null when unassigned. */
        assigneeSubject: text("assignee_subject"),
    },
    (table) => [
        index("tasks_organization_idx").on(table.organizationId),
        index("tasks_project_idx").on(table.projectId),
        index("tasks_parent_idx").on(table.parentTaskId),
    ],
);

export type OrganizationRow = typeof organizations.$inferSelect;
export type TeamRow = typeof teams.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;
