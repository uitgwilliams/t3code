import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  RepositoryIdentityResolver,
  RepositoryIdentityUnavailableError,
} from "../project/RepositoryIdentityResolver.ts";
import { expect, vi } from "vite-plus/test";

import { makeOpenCodeProjectPolicy } from "./OpenCodeProjectPolicy.ts";

const openCode = ProviderDriverKind.make("opencode");
const codex = ProviderDriverKind.make("codex");
const hostLayer = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));

const project = ProjectId.make("project-a");
const workspaceRoot = "/workspace/project";
const otherFolder = "/workspace/worktree";
const publicKey = "github.com/uitgwilliams/t3code";
const publicIdentity = {
  canonicalKey: publicKey,
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: `https://${publicKey}`,
  },
  rootPath: workspaceRoot,
} as const;
const layerProject = Layer.effect(
  ProjectStore.ProjectStoreV2,
  Effect.gen(function* () {
    const store = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-01-01T00:00:00.000Z";
    yield* store.apply({
      aggregateKind: "project",
      aggregateId: project,
      sequence: 1,
      occurredAt: at,
      eventId: EventId.make("test-project"),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: project,
        title: "Project",
        workspaceRoot,
        scripts: [],
        defaultModelSelection: null,
        createdAt: at,
        updatedAt: at,
      },
    });
    return store;
  }),
).pipe(Layer.provide(ProjectStore.layer), Layer.provide(SqlitePersistence.layerMemory));
const config = {
  schema: 1,
  enabled: false,
  killSwitch: true,
  trialEpoch: "epoch",
  enrolledProjects: [project],
  allowGeneral: false,
  monthlyHeadroomStopPct: 10,
  peakWindowsEt: [],
  extraProtectedPathGlobs: [],
  arms: {},
};

const layerReader = (read: Effect.Effect<unknown>) =>
  Layer.effect(
    ProviderHost,
    Effect.map(ProviderHost, (host) => ({ ...host, readOpenCodeTrialConfig: read })),
  ).pipe(Layer.provide(hostLayer));

const layerPublicResolver = Layer.succeed(RepositoryIdentityResolver, {
  resolve: () => Effect.succeed(publicIdentity),
});

it.effect("ordinary enrollment is read fresh and malformed configs fail closed", () =>
  Effect.gen(function* () {
    const read = vi.fn<() => unknown>(() => config);
    const services = yield* Layer.build(
      Layer.mergeAll(layerReader(Effect.sync(read)), layerProject, layerPublicResolver),
    );
    const { allowsProject: allowed } = yield* makeOpenCodeProjectPolicy().pipe(
      Effect.provide(services),
    );
    expect(yield* allowed(openCode, project, workspaceRoot)).toBe(true);
    for (const invalid of [
      null,
      {},
      { ...config, unexpected: true },
      { ...config, enrolledProjects: [] },
      { ...config, enrolledProjects: [project, project] },
      { ...config, extraProtectedPathGlobs: ["../*"] },
    ]) {
      read.mockReturnValueOnce(invalid);
      expect(yield* allowed(openCode, project, workspaceRoot)).toBe(false);
    }
    expect(yield* allowed(openCode, ProjectId.make("project-b"), workspaceRoot)).toBe(false);
    expect(yield* allowed(openCode, undefined, workspaceRoot)).toBe(false);
    expect(yield* allowed(openCode, project, workspaceRoot, true)).toBe(true);
    expect(yield* allowed(codex, project, workspaceRoot)).toBe(true);
    expect(read).toHaveBeenCalledTimes(8);
  }),
);

it.effect("a host without a config reader refuses ordinary OpenCode", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      Layer.mergeAll(hostLayer, layerProject, layerPublicResolver),
    );
    const { allowsProject } = yield* makeOpenCodeProjectPolicy().pipe(Effect.provide(services));
    expect(yield* allowsProject(openCode, project, workspaceRoot)).toBe(false);
  }),
);

it.effect("requires a resolver and checks the project root and the actual folder fresh", () =>
  Effect.gen(function* () {
    const context = Layer.merge(layerReader(Effect.succeed(config)), layerProject);
    const missing = yield* makeOpenCodeProjectPolicy().pipe(
      Effect.provide(yield* Layer.build(context)),
    );
    expect(yield* missing.allowsProject(openCode, project, workspaceRoot)).toBe(false);
    expect(yield* missing.allowsScan(openCode, workspaceRoot)).toBe(false);

    const resolve = vi.fn<RepositoryIdentityResolver["Service"]["resolve"]>(() =>
      Effect.succeed(publicIdentity),
    );
    const services = yield* Layer.build(
      Layer.merge(context, Layer.succeed(RepositoryIdentityResolver, { resolve })),
    );
    const { allowsProject } = yield* makeOpenCodeProjectPolicy().pipe(Effect.provide(services));
    expect(yield* allowsProject(openCode, project, otherFolder)).toBe(true);
    expect(resolve.mock.calls).toEqual([
      [workspaceRoot, { refresh: true }],
      [otherFolder, { refresh: true }],
    ]);
    const privateKey = "github.com/example/private";
    resolve.mockReturnValueOnce(Effect.succeed({ ...publicIdentity, canonicalKey: privateKey }));
    expect(yield* allowsProject(openCode, project, otherFolder)).toBe(false);
    for (const result of [
      Effect.succeed(null),
      Effect.fail(new RepositoryIdentityUnavailableError({ cwd: otherFolder })),
      Effect.succeed({
        ...publicIdentity,
        origin: { canonicalKey: privateKey, remoteUrl: `https://${privateKey}` },
      }),
    ]) {
      resolve.mockReturnValueOnce(Effect.succeed(publicIdentity)).mockReturnValueOnce(result);
      expect(yield* allowsProject(openCode, project, otherFolder)).toBe(false);
    }
  }),
);
