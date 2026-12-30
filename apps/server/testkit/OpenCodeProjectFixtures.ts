import * as NodeServices from "@effect/platform-node/NodeServices";
import { EventId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ProjectStoreV2 } from "../src/orchestration-v2/ProjectStore.ts";
import { VcsProcess } from "../src/vcs/VcsProcess.ts";

export const publicOpenCodeOrigin = "https://github.com/uitgwilliams/t3code";

export const layerOpenCodeConfig = (projects: Effect.Effect<ReadonlyArray<ProjectId>>) =>
  TestProviderHost.layer({
    readOpenCodeTrialConfig: projects.pipe(
      Effect.map((enrolledProjects) => ({
        schema: 1,
        enabled: true,
        killSwitch: false,
        trialEpoch: "epoch",
        enrolledProjects,
        allowGeneral: false,
        monthlyHeadroomStopPct: 10,
        peakWindowsEt: [],
        extraProtectedPathGlobs: [],
        arms: {},
      })),
    ),
  }).pipe(Layer.provide(NodeServices.layer));

export const gitWithOrigin = (origin: (cwd: string) => string): VcsProcess["Service"] => ({
  run: ({ args, cwd, operation }) =>
    Effect.sync(() => {
      if (operation !== "OpenCodeProjectRemote.inspect")
        throw new Error("Unexpected Git operation");
      const stdout = args.includes("rev-parse")
        ? "true\n\n"
        : args.includes("--null")
          ? `${origin(cwd)}\0`
          : `${origin(cwd)}\n`;
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout,
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      } as const;
    }),
});

export const layerOpenCodeEnrollment = (projects: Effect.Effect<ReadonlyArray<ProjectId>>) =>
  Layer.merge(
    layerOpenCodeConfig(projects),
    Layer.succeed(
      VcsProcess,
      gitWithOrigin(() => publicOpenCodeOrigin),
    ),
  );

export const seedOpenCodeProject = Effect.fn("OpenCodeProjectFixtures.seed")(function* (
  projectId: ProjectId,
  workspaceRoot: string,
) {
  const projects = yield* ProjectStoreV2;
  const at = "2026-01-01T00:00:00.000Z";
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    occurredAt: at,
    eventId: EventId.make(`project:${projectId}`),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "OpenCode test project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
});
