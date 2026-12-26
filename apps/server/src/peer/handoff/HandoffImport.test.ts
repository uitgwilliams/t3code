import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(HandoffGit.layer.pipe(Layer.provide(VcsProcess.layer))),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.live("makes no checkout when its location goes missing while the bundle is fetched", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processes = yield* VcsProcess.VcsProcess;
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-import-" }),
    );
    const origin = path.join(root, "origin.git");
    const source = path.join(root, "source");
    const repoRoot = path.join(root, "destination");
    const outDir = path.join(root, "out");
    const drive = path.join(root, "drive");
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      processes
        .run({ operation: "HandoffImport.test", command: "git", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const commit = (message: string) =>
      git(
        source,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        message,
      );
    yield* fileSystem.makeDirectory(outDir);
    yield* git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    yield* git(root, "init", "--quiet", "--initial-branch=main", source);
    yield* commit("start");
    yield* git(source, "remote", "add", "origin", origin);
    yield* git(source, "push", "--quiet", "origin", "main");
    yield* git(root, "clone", "--quiet", origin, repoRoot);
    yield* git(source, "checkout", "--quiet", "-b", "fix/login");
    yield* commit("unpushed");

    let unplugged = false;
    const unplugsOnFetch = Layer.succeed(VcsProcess.VcsProcess, {
      run: (input) =>
        Effect.gen(function* () {
          if (!unplugged && input.args.includes("fetch") && (yield* fileSystem.exists(drive))) {
            unplugged = true;
            yield* fileSystem.rename(drive, `${drive}-unplugged`);
          }
        }).pipe(Effect.orDie, Effect.andThen(processes.run(input))),
    });

    const failure = yield* Effect.gen(function* () {
      const packed = yield* (yield* HandoffGit.HandoffGit).pack({
        cwd: source,
        handoffId: "handoff",
        outDir,
      });
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const attachmentId = createPendingAttachmentId("bundle");
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.copyFile(
        packed.bundlePath,
        path.join(attachmentsDir, `${attachmentId}.bundle`),
      );
      yield* (yield* PendingUploadOwners.PendingUploadOwners).record(attachmentId, "client:me");
      return yield* (yield* HandoffImport.HandoffImport)
        .applyBundle({
          projectId: ProjectId.make("project-1"),
          repoRoot,
          handoffId: "handoff",
          uploadOwner: "client:me",
          fenced: false,
          bundle: {
            attachmentId,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          },
        })
        .pipe(Effect.flip);
    }).pipe(
      Effect.provide(
        HandoffImport.layer.pipe(
          Layer.provideMerge(PendingUploadOwners.layer),
          Layer.provideMerge(HandoffGit.layer.pipe(Layer.provide(unplugsOnFetch))),
          Layer.provide(ServerSettings.layerTest({ worktreesDirectory: drive })),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" }),
          ),
        ),
      ),
    );

    expect(unplugged).toBe(true);
    expect(failure.message).toContain("is not available");
    expect(yield* fileSystem.exists(drive)).toBe(false);
    expect(yield* git(repoRoot, "branch", "--list", "fix/login")).toBe("");
  }).pipe(
    Effect.scoped,
    Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
