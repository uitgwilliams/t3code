import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

export const projectLimit = 50;
export const candidateLimit = 200;

export const selectOverviewProjects = (sql: SqlClient.SqlClient) =>
  SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.optionalKey(ProjectId) }),
    Result: Schema.Struct({
      projectId: ProjectId,
      shortName: Schema.NullOr(Schema.String),
      leadThreadId: Schema.NullOr(ThreadId),
    }),
    execute: ({ projectId }) =>
      sql`
      SELECT project_id AS "projectId",
             CASE WHEN deleted_at IS NULL AND archived_at IS NULL
                  THEN substr(title, 1, 160) END AS "shortName",
             CASE WHEN deleted_at IS NULL AND archived_at IS NULL
                  THEN lead_thread_id END AS "leadThreadId"
      FROM projection_projects
      ${projectId === undefined ? sql`` : sql`WHERE project_id = ${projectId}`}
      ORDER BY project_id
      LIMIT ${candidateLimit + 1}
    `.pipe(NodeSqliteClient.readOnly),
  });
