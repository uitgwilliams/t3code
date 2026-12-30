import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { hasOpenCodeEnrollment } from "../../../../packages/provider-opencode/src/server/OpenCodeTrialConfig.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import { readOpenCodeTrialConfig } from "./OpenCodeTrialConfig.ts";

export const OPENCODE_PROJECT_REFUSAL = "OpenCode is unavailable for this project.";
const PUBLIC_REPOSITORY = "github.com/uitgwilliams/t3code";

export const makeOpenCodeProjectPolicy = Effect.fn("OpenCodeProjectPolicy.make")(function* () {
  const host = yield* Effect.serviceOption(ProviderHost);
  const resolver = yield* Effect.serviceOption(RepositoryIdentityResolver);
  const projects = yield* Effect.serviceOption(ProjectStoreV2);
  // The server supplies ProviderHost to driver hydration, so other services use the same live reader.
  const read = Option.isSome(host)
    ? (host.value.readOpenCodeTrialConfig ?? Effect.succeed(null))
    : readOpenCodeTrialConfig();
  const isPublicFolder = (cwd: string) =>
    Option.isNone(resolver)
      ? Effect.succeed(false)
      : resolver.value.resolve(cwd, { refresh: true }).pipe(
          Effect.map(
            (identity) =>
              identity?.canonicalKey === PUBLIC_REPOSITORY &&
              (identity.origin?.canonicalKey ?? PUBLIC_REPOSITORY) === PUBLIC_REPOSITORY,
          ),
          Effect.orElseSucceed(() => false),
        );
  const allowsProject = Effect.fn("OpenCodeProjectPolicy.allowsProject")(function* (
    driver: ProviderDriverKind | undefined,
    projectId: ProjectId | null | undefined,
    cwd: string | null,
    trial = false,
    extraRoots: ReadonlyArray<string> = [],
  ) {
    if (driver !== "opencode" || trial) return true;
    if (projectId == null || Option.isNone(projects) || Option.isNone(resolver)) return false;
    if (!hasOpenCodeEnrollment(yield* read, projectId)) return false;
    const project = yield* projects.value.get(projectId).pipe(Effect.orElseSucceed(Option.none));
    if (Option.isNone(project)) return false;
    const { workspaceRoot } = project.value;
    const folders = new Set([workspaceRoot, cwd ?? workspaceRoot, ...extraRoots]);
    for (const folder of folders) {
      if (!(yield* isPublicFolder(folder))) return false;
    }
    return true;
  });
  const allowsScan = Effect.fn("OpenCodeProjectPolicy.allowsScan")(function* (
    driver: ProviderDriverKind,
    cwd: string,
  ) {
    if (driver !== "opencode") return true;
    if (Option.isNone(resolver) || !hasOpenCodeEnrollment(yield* read)) return false;
    return yield* isPublicFolder(cwd);
  });
  return { allowsProject, allowsScan };
});
