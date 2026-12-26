import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import {
  awaitCliNotarization,
  signMacArchiveContents,
  stageRuntimeExternals,
} from "./build-cli-archive.ts";
import { resolveFffNativeDependencies, STAGE_INSTALL_ARGS } from "./build-desktop-artifact.ts";
import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { selectDesktopRuntimeExternalDependencies } from "./lib/desktop-external-packages.ts";
import { loadStageLockfilePlan, readPnpmLockfile } from "./lib/stage-lockfile.ts";

const signedEnv = {
  T3CODE_CLI_MAC_SIGN_IDENTITY: "Developer ID Application: Test (TEAM)",
  APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
  APPLE_API_KEY_ID: "TEST",
  APPLE_API_ISSUER: "issuer",
};

type NotaryReply = { readonly exitCode: number; readonly stdout?: string };

/** Stands in for `xcrun notarytool`, codesign and ditto; records each invocation. */
function stubSpawner(notary: (subcommand: string) => NotaryReply) {
  const calls: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const argv = ChildProcess.isStandardCommand(command)
      ? [command.command, ...command.args.map(String)]
      : [];
    calls.push(argv);
    const reply = argv[1] === "notarytool" ? notary(argv[2] ?? "") : { exitCode: 0 };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply.exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(reply.exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: reply.stdout ? Stream.make(new TextEncoder().encode(reply.stdout)) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { calls, spawner };
}

const withStubs = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  stub: ReturnType<typeof stubSpawner>,
  env: Record<string, string> = signedEnv,
) =>
  effect.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stub.spawner),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const makeContent = Effect.fn("test.makeContent")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-notary-" });
  const contentDir = path.join(root, "content");
  yield* fs.makeDirectory(contentDir);
  const executablePath = path.join(contentDir, "t3");
  yield* fs.writeFileString(executablePath, "t3");
  return { root, contentDir, executablePath, submissionFile: path.join(root, "submission") };
});

const notarySubcommands = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((argv) => argv[1] === "notarytool").map((argv) => argv.slice(2));

it.layer(NodeServices.layer)("build-cli-archive notarization", (it) => {
  it.effect("records a deferred submission without waiting, then gates on Accepted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Apple documents id and path for an unwaited submit; a pending status must not fail it.
      for (const submitted of [
        '{"id":"new-id","message":"Successfully uploaded file","path":"t3.zip"}',
        '{"id":"new-id","status":"In Progress"}',
      ]) {
        const content = yield* makeContent();
        yield* fs.writeFileString(content.submissionFile, "stale-id");
        const stub = stubSpawner((subcommand) =>
          subcommand === "submit"
            ? { exitCode: 0, stdout: submitted }
            : { exitCode: 0, stdout: '{"id":"new-id","status":"Accepted"}' },
        );

        yield* withStubs(
          signMacArchiveContents({
            repoRoot: content.root,
            contentDir: content.contentDir,
            executablePath: content.executablePath,
            notarySubmissionFile: Option.some(content.submissionFile),
          }),
          stub,
        );
        assert.equal(yield* fs.readFileString(content.submissionFile), "new-id");
        const [submit] = notarySubcommands(stub.calls);
        assert.equal(submit?.[0], "submit");
        assert.isFalse(submit?.includes("--wait"));

        yield* withStubs(awaitCliNotarization(content.submissionFile), stub);
        assert.deepEqual(notarySubcommands(stub.calls)[1]?.slice(0, 2), ["wait", "new-id"]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails the gate unless Apple accepted the submission", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly wait: NotaryReply;
        readonly submitted?: boolean;
        readonly env?: Record<string, string>;
        readonly error: string | undefined;
        readonly fetchesLog?: boolean;
      }> = [
        {
          name: "invalid",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "rejected with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Rejected"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "still in progress",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "still in progress with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "notarytool failed",
          wait: { exitCode: 69 },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "no status",
          wait: { exitCode: 0, stdout: '{"id":"sub"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "accepted with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Accepted"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "submission missing",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          submitted: false,
          error: "CliArchiveInputMissingError",
        },
        {
          name: "submission without credentials",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          env: { T3CODE_CLI_MAC_SIGN_IDENTITY: signedEnv.T3CODE_CLI_MAC_SIGN_IDENTITY },
          error: "CliArchiveInputMissingError",
        },
        {
          name: "notarization not configured",
          wait: { exitCode: 0 },
          submitted: false,
          env: {},
          error: undefined,
        },
      ];
      for (const testCase of cases) {
        const content = yield* makeContent();
        if (testCase.submitted !== false) yield* fs.writeFileString(content.submissionFile, "sub");
        const stub = stubSpawner(() => testCase.wait);
        const exit = yield* withStubs(
          awaitCliNotarization(content.submissionFile),
          stub,
          testCase.env,
        ).pipe(Effect.flip, Effect.option);
        assert.equal(Option.getOrUndefined(exit)?._tag, testCase.error, testCase.name);
        assert.equal(
          notarySubcommands(stub.calls).some((argv) => argv[0] === "log"),
          testCase.fetchesLog ?? false,
          testCase.name,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails a standalone build whose waited submission is not Accepted", () =>
    Effect.gen(function* () {
      const content = yield* makeContent();
      const stub = stubSpawner(() => ({ exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' }));
      const error = yield* withStubs(
        signMacArchiveContents({
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          notarySubmissionFile: Option.none(),
        }),
        stub,
      ).pipe(Effect.flip);
      assert.equal(error._tag, "CliArchiveNotarizationRejectedError");
      assert.isTrue(notarySubcommands(stub.calls)[0]?.includes("--wait"));
    }).pipe(Effect.scoped),
  );
});

const decodeYamlUnknown = Schema.decodeEffect(
  fromYaml(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeJsonUnknown = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const syntheticServerDependencies = {
  "@ff-labs/fff-node": "0.11.0",
  "node-pty": "^1.2.0-beta.15",
  "onnxruntime-node": "1.31.1",
  "transcribe-cpp": "0.4.1",
  zod: "^4.6.5",
  effect: "4.1.6",
} as const;

const syntheticWorkspaceYaml = `allowBuilds:
  koffi: false
  node-pty: true
overrides:
  koffi: "^3.0.0"
  "dbus-next>usocket": "-"
patchedDependencies:
  node-pty@1.2.0-beta.15: patches/node-pty@1.2.0-beta.15.patch
  unrelated@1.0.0: patches/unrelated@1.0.0.patch
`;

const syntheticRepoLockfileYaml = `---
lockfileVersion: '9.0'

importers:
  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.14.0
        version: 12.14.0

packages: {}
snapshots: {}

---
lockfileVersion: '9.0'

patchedDependencies:
  node-pty@1.2.0-beta.15: abc123

importers:
  apps/server:
    dependencies:
      '@ff-labs/fff-node':
        specifier: 0.11.0
        version: 0.11.0
      node-pty:
        specifier: ^1.2.0-beta.15
        version: 1.2.0-beta.15(patch_hash=abc123)
      onnxruntime-node:
        specifier: 1.31.1
        version: 1.31.1
      transcribe-cpp:
        specifier: 0.4.1
        version: 0.4.1
      zod:
        specifier: ^4.6.5
        version: 4.6.7

packages:
  '@ff-labs/fff-bin-linux-x64-gnu@0.11.0':
    resolution: {integrity: sha512-fffgnu}
    os: [linux]
    cpu: [x64]
    libc: [glibc]
  '@ff-labs/fff-bin-linux-x64-musl@0.11.0':
    resolution: {integrity: sha512-fffmusl}
    os: [linux]
    cpu: [x64]
    libc: [musl]
  '@ff-labs/fff-node@0.11.0':
    resolution: {integrity: sha512-fffnode}
  '@koromix/koffi-linux-x64@3.3.6':
    resolution: {integrity: sha512-koffilinux}
    os: [linux]
    cpu: [x64]
  koffi@3.3.6:
    resolution: {integrity: sha512-koffi336}
  node-addon-api@7.1.1:
    resolution: {integrity: sha512-addon711}
  node-pty@1.2.0-beta.15:
    resolution: {integrity: sha512-nodepty}
  onnxruntime-node@1.31.1:
    resolution: {integrity: sha512-onnx1311}
  transcribe-cpp@0.4.1:
    resolution: {integrity: sha512-transcribe}
  zod@4.6.7:
    resolution: {integrity: sha512-zod467}

snapshots:
  '@ff-labs/fff-bin-linux-x64-gnu@0.11.0':
    optional: true
  '@ff-labs/fff-bin-linux-x64-musl@0.11.0':
    optional: true
  '@ff-labs/fff-node@0.11.0':
    optionalDependencies:
      '@ff-labs/fff-bin-linux-x64-gnu': 0.11.0
      '@ff-labs/fff-bin-linux-x64-musl': 0.11.0
  '@koromix/koffi-linux-x64@3.3.6':
    optional: true
  koffi@3.3.6:
    optionalDependencies:
      '@koromix/koffi-linux-x64': 3.3.6
  node-addon-api@7.1.1: {}
  node-pty@1.2.0-beta.15(patch_hash=abc123):
    dependencies:
      node-addon-api: 7.1.1
  onnxruntime-node@1.31.1: {}
  transcribe-cpp@0.4.1:
    dependencies:
      koffi: 3.3.6
  zod@4.6.7: {}
`;

const makeStagedLockfileYaml = (koffiVersion: string) => `lockfileVersion: '9.0'

patchedDependencies:
  node-pty@1.2.0-beta.15: abc123

importers:
  .:
    dependencies:
      '@ff-labs/fff-bin-linux-x64-gnu':
        specifier: 0.11.0
        version: 0.11.0
      '@ff-labs/fff-node':
        specifier: 0.11.0
        version: 0.11.0
      node-pty:
        specifier: 1.2.0-beta.15
        version: 1.2.0-beta.15(patch_hash=abc123)
      onnxruntime-node:
        specifier: 1.31.1
        version: 1.31.1
      transcribe-cpp:
        specifier: 0.4.1
        version: 0.4.1
      zod:
        specifier: 4.6.7
        version: 4.6.7

packages:
  '@ff-labs/fff-bin-linux-x64-gnu@0.11.0':
    resolution: {integrity: sha512-fffgnu}
  '@ff-labs/fff-bin-linux-x64-musl@0.11.0':
    resolution: {integrity: sha512-fffmusl}
  '@ff-labs/fff-node@0.11.0':
    resolution: {integrity: sha512-fffnode}
  '@koromix/koffi-linux-x64@${koffiVersion}':
    resolution: {integrity: sha512-koffilinux}
  koffi@${koffiVersion}:
    resolution: {integrity: sha512-koffi336}
  node-addon-api@7.1.1:
    resolution: {integrity: sha512-addon711}
  node-pty@1.2.0-beta.15:
    resolution: {integrity: sha512-nodepty}
  onnxruntime-node@1.31.1:
    resolution: {integrity: sha512-onnx1311}
  transcribe-cpp@0.4.1:
    resolution: {integrity: sha512-transcribe}
  zod@4.6.7:
    resolution: {integrity: sha512-zod467}

snapshots:
  '@ff-labs/fff-bin-linux-x64-gnu@0.11.0': {}
  '@ff-labs/fff-bin-linux-x64-musl@0.11.0':
    optional: true
  '@ff-labs/fff-node@0.11.0':
    optionalDependencies:
      '@ff-labs/fff-bin-linux-x64-gnu': 0.11.0
      '@ff-labs/fff-bin-linux-x64-musl': 0.11.0
  '@koromix/koffi-linux-x64@${koffiVersion}': {}
  koffi@${koffiVersion}:
    optionalDependencies:
      '@koromix/koffi-linux-x64': ${koffiVersion}
  node-addon-api@7.1.1: {}
  node-pty@1.2.0-beta.15(patch_hash=abc123):
    dependencies:
      node-addon-api: 7.1.1
  onnxruntime-node@1.31.1: {}
  transcribe-cpp@0.4.1:
    dependencies:
      koffi: ${koffiVersion}
  zod@4.6.7: {}
`;

const writePackageManifest = Effect.fn("test.writePackageManifest")(function* (
  nodeModulesRoot: string,
  name: string,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pkgDir = path.join(nodeModulesRoot, ...name.split("/"));
  yield* fs.makeDirectory(pkgDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(pkgDir, "package.json"),
    `${JSON.stringify({ name, version })}\n`,
  );
  return pkgDir;
});

const makeInstallFixture = Effect.fn("test.makeInstallFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-stage-" });
  const repoRoot = path.join(root, "repo");
  const stageDir = path.join(root, "stage");
  yield* fs.makeDirectory(path.join(repoRoot, "patches"), { recursive: true });
  yield* fs.makeDirectory(stageDir, { recursive: true });
  yield* fs.writeFileString(path.join(repoRoot, "pnpm-workspace.yaml"), syntheticWorkspaceYaml);
  yield* fs.writeFileString(path.join(repoRoot, "pnpm-lock.yaml"), syntheticRepoLockfileYaml);
  yield* fs.writeFileString(
    path.join(repoRoot, "patches/node-pty@1.2.0-beta.15.patch"),
    "patch-body\n",
  );
  return { repoRoot, stageDir };
});

const makeInstallSpawner = <E>(
  onInstall: (
    cwd: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<void, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return ChildProcessSpawner.make((command) => {
      const cwd = ChildProcess.isStandardCommand(command) ? (command.options.cwd ?? "") : "";
      const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
      return onInstall(cwd, args).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.orDie,
        Effect.as(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(0),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    });
  });

it.layer(NodeServices.layer)("build-cli-archive lockfile staging", (it) => {
  it.effect(
    "writes a pruned pnpm-lock.yaml and runs --frozen-lockfile while preserving stage settings and cleanup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { repoRoot, stageDir } = yield* makeInstallFixture();

        let capturedPackageJson: Record<string, unknown> | undefined;
        let capturedWorkspaceYaml: Record<string, unknown> | undefined;
        let capturedInstallArgs: ReadonlyArray<string> = [];
        let capturedPrunedLockfile: Effect.Success<ReturnType<typeof readPnpmLockfile>> | undefined;

        const spawner = yield* makeInstallSpawner((cwd, args) =>
          Effect.gen(function* () {
            capturedInstallArgs = args;
            capturedPackageJson = yield* decodeJsonUnknown(
              yield* fs.readFileString(path.join(cwd, "package.json")),
            );
            capturedWorkspaceYaml = yield* decodeYamlUnknown(
              yield* fs.readFileString(path.join(cwd, "pnpm-workspace.yaml")),
            );
            capturedPrunedLockfile = yield* readPnpmLockfile(path.join(cwd, "pnpm-lock.yaml"), [
              ".",
            ]);

            const nodeModules = path.join(cwd, "node_modules");
            yield* writePackageManifest(nodeModules, "@ff-labs/fff-node", "0.11.0");
            yield* writePackageManifest(nodeModules, "@ff-labs/fff-bin-linux-x64-gnu", "0.11.0");
            const nodePtyDir = yield* writePackageManifest(
              nodeModules,
              "node-pty",
              "1.2.0-beta.15",
            );
            yield* writePackageManifest(nodeModules, "node-addon-api", "7.1.1");
            yield* fs.makeDirectory(path.join(nodeModules, "@cursor/sdk/dist"), {
              recursive: true,
            });
            const onnxDir = yield* writePackageManifest(nodeModules, "onnxruntime-node", "1.31.1");
            yield* writePackageManifest(nodeModules, "transcribe-cpp", "0.4.1");
            yield* writePackageManifest(nodeModules, "koffi", "3.3.6");
            yield* writePackageManifest(nodeModules, "@koromix/koffi-linux-x64", "3.3.6");
            yield* writePackageManifest(nodeModules, "zod", "4.6.7");

            yield* fs.makeDirectory(path.join(onnxDir, "bin/napi-v6/linux/x64"), {
              recursive: true,
            });
            yield* fs.makeDirectory(path.join(onnxDir, "bin/napi-v6/linux/arm64"), {
              recursive: true,
            });
            yield* fs.makeDirectory(path.join(onnxDir, "bin/napi-v6/darwin/arm64"), {
              recursive: true,
            });
            yield* fs.makeDirectory(path.join(nodePtyDir, "prebuilds/linux-x64"), {
              recursive: true,
            });
            yield* fs.makeDirectory(path.join(nodePtyDir, "prebuilds/darwin-arm64"), {
              recursive: true,
            });
            yield* fs.makeDirectory(path.join(nodePtyDir, "node_modules/.bin"), {
              recursive: true,
            });
          }),
        );

        yield* stageRuntimeExternals({
          repoRoot,
          stageDir,
          platform: "linux",
          arch: "x64",
          version: "0.1.13",
          serverDependencies: syntheticServerDependencies,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        assert.deepStrictEqual(capturedInstallArgs, [...STAGE_INSTALL_ARGS]);
        assert.isTrue(capturedInstallArgs.includes("--frozen-lockfile"));
        assert.deepStrictEqual(capturedPackageJson?.dependencies, {
          "@ff-labs/fff-node": "0.11.0",
          "@ff-labs/fff-bin-linux-x64-gnu": "0.11.0",
          "node-pty": "1.2.0-beta.15",
          "onnxruntime-node": "1.31.1",
          "transcribe-cpp": "0.4.1",
          zod: "4.6.7",
        });
        assert.equal(capturedWorkspaceYaml?.nodeLinker, "hoisted");
        assert.isUndefined(capturedWorkspaceYaml?.packageExtensions);
        assert.deepStrictEqual(capturedWorkspaceYaml?.supportedArchitectures, {
          os: ["linux"],
          cpu: ["x64"],
          libc: ["glibc"],
        });
        assert.deepStrictEqual(capturedWorkspaceYaml?.allowBuilds, {
          koffi: false,
          "node-pty": true,
        });
        assert.deepStrictEqual(capturedWorkspaceYaml?.patchedDependencies, {
          "node-pty@1.2.0-beta.15": "patches/node-pty@1.2.0-beta.15.patch",
        });
        assert.deepStrictEqual(capturedWorkspaceYaml?.overrides, {
          koffi: "^3.0.0",
          "dbus-next>usocket": "-",
        });

        const prunedLock = capturedPrunedLockfile?.lockfile;
        assert.isDefined(prunedLock);
        assert.isDefined(capturedPrunedLockfile?.leadingDocument);
        assert.deepStrictEqual(prunedLock?.patchedDependencies, {
          "node-pty@1.2.0-beta.15": "abc123",
        });
        assert.equal(
          prunedLock?.importers?.["."]?.dependencies?.["node-pty"]?.version,
          "1.2.0-beta.15(patch_hash=abc123)",
        );
        assert.equal(prunedLock?.snapshots?.["transcribe-cpp@0.4.1"]?.dependencies?.koffi, "3.3.6");
        // Promoted direct fff binaries must not stay optional in the pruned lockfile,
        // while unpromoted musl binaries stay optional so glibc staging skips them.
        assert.isUndefined(
          prunedLock?.snapshots?.["@ff-labs/fff-bin-linux-x64-gnu@0.11.0"]?.optional,
        );
        assert.isTrue(prunedLock?.snapshots?.["@ff-labs/fff-bin-linux-x64-musl@0.11.0"]?.optional);
        // Platform metadata on packages must be preserved for pnpm's platform filtering.
        assert.deepStrictEqual(prunedLock?.packages?.["@koromix/koffi-linux-x64@3.3.6"]?.os, [
          "linux",
        ]);

        assert.isFalse(yield* fs.exists(path.join(stageDir, "package.json")));
        assert.isFalse(yield* fs.exists(path.join(stageDir, "pnpm-workspace.yaml")));
        assert.isFalse(yield* fs.exists(path.join(stageDir, "pnpm-lock.yaml")));
        assert.isFalse(yield* fs.exists(path.join(stageDir, "patches")));
        assert.isTrue(
          yield* fs.exists(
            path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6/linux/x64"),
          ),
        );
        assert.isFalse(
          yield* fs.exists(
            path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6/linux/arm64"),
          ),
        );
        assert.isFalse(
          yield* fs.exists(path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6/darwin")),
        );
        assert.isTrue(
          yield* fs.exists(path.join(stageDir, "node_modules/node-pty/prebuilds/linux-x64")),
        );
        assert.isFalse(
          yield* fs.exists(path.join(stageDir, "node_modules/node-pty/prebuilds/darwin-arm64")),
        );
        assert.isFalse(
          yield* fs.exists(path.join(stageDir, "node_modules/node-pty/node_modules/.bin")),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("fails loudly when transitive koffi drifts from pnpm-lock.yaml (3.4.0 vs 3.3.6)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoRoot, stageDir } = yield* makeInstallFixture();

      const spawner = yield* makeInstallSpawner((cwd) =>
        Effect.gen(function* () {
          const nodeModules = path.join(cwd, "node_modules");
          yield* writePackageManifest(nodeModules, "@ff-labs/fff-node", "0.11.0");
          yield* writePackageManifest(nodeModules, "@ff-labs/fff-bin-linux-x64-gnu", "0.11.0");
          yield* writePackageManifest(nodeModules, "node-pty", "1.2.0-beta.15");
          yield* writePackageManifest(nodeModules, "node-addon-api", "7.1.1");
          yield* writePackageManifest(nodeModules, "onnxruntime-node", "1.31.1");
          yield* writePackageManifest(nodeModules, "transcribe-cpp", "0.4.1");
          // Simulates the nightly 1000018 regression where koffi drifted from 3.3.6 to 3.4.0.
          yield* writePackageManifest(nodeModules, "koffi", "3.4.0");
          yield* writePackageManifest(nodeModules, "@koromix/koffi-linux-x64", "3.4.0");
          yield* writePackageManifest(nodeModules, "zod", "4.6.7");
          yield* fs.writeFileString(
            path.join(cwd, "pnpm-lock.yaml"),
            makeStagedLockfileYaml("3.4.0"),
          );
        }),
      );

      const error = yield* stageRuntimeExternals({
        repoRoot,
        stageDir,
        platform: "linux",
        arch: "x64",
        version: "0.1.13",
        serverDependencies: syntheticServerDependencies,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.flip);

      assert.equal(error._tag, "StageLockfileMismatchError");
      assert.include(error.message, "koffi");
      assert.include(error.message, "3.4.0");
      assert.include(error.message, "3.3.6");
    }).pipe(Effect.scoped),
  );

  it.effect("builds valid pruned lockfiles from the repo pnpm-lock.yaml for CLI and desktop", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const workspace = yield* decodeYamlUnknown(
        yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml")),
      );
      const workspacePatchedDependencies = workspace.patchedDependencies as Record<string, string>;
      const serverExternals = Object.keys(
        selectCliRuntimeExternalDependencies(serverPackageJson.dependencies),
      );
      const desktopExternals = Object.keys(
        selectDesktopRuntimeExternalDependencies(desktopPackageJson.dependencies),
      );
      const fffLinux = Object.keys(
        resolveFffNativeDependencies(
          "linux",
          "x64",
          serverPackageJson.dependencies["@ff-labs/fff-node"],
        ),
      );

      const cliPlan = yield* loadStageLockfilePlan({
        repoRoot,
        sources: [{ importer: "apps/server", dependencyNames: serverExternals }],
        extraDirectDependencies: fffLinux,
        workspacePatchedDependencies,
      });

      const lockedKoffi = [...(cliPlan.versionsByPackage.get("koffi") ?? [])];
      assert.equal(lockedKoffi.length, 1);
      const transcribeVersion = cliPlan.directDependencies["transcribe-cpp"];
      assert.isDefined(transcribeVersion);
      assert.equal(
        cliPlan.requiredEdgesByParentKey.get(`transcribe-cpp@${transcribeVersion}`)?.get("koffi")
          ?.version,
        lockedKoffi[0],
      );
      assert.isDefined(cliPlan.expectedPatchHashes.get("node-pty@1.2.0-beta.15"));
      assert.isTrue(cliPlan.lockfileYaml.includes("koffi: 3.3.6"));
      for (const [name, spec] of Object.entries(cliPlan.directDependencies)) {
        assert.notMatch(spec, /^[\^~]|^(catalog|workspace):/, `direct dep ${name} must be exact`);
      }

      const desktopPlan = yield* loadStageLockfilePlan({
        repoRoot,
        sources: [
          { importer: "apps/server", dependencyNames: serverExternals },
          { importer: "apps/desktop", dependencyNames: desktopExternals },
        ],
        devSources: [{ importer: "apps/desktop", dependencyNames: ["electron"] }],
        extraDirectDependencies: fffLinux,
        workspacePatchedDependencies,
        optionalPeerExtensions: {
          "electron-webauthn": { peerDependenciesMeta: { typescript: { optional: true } } },
          "@electron-webauthn/macos": { peerDependenciesMeta: { typescript: { optional: true } } },
        },
      });

      assert.isFalse(desktopPlan.versionsByPackage.has("typescript"));
      assert.isFalse(desktopPlan.versionsByPackage.has("electron"));
      assert.equal(desktopPlan.devDependencies.electron, desktopPackageJson.dependencies.electron);
      assert.equal(
        desktopPlan.requiredEdgesByParentKey
          .get(`node-pty@${desktopPlan.directDependencies["node-pty"]}`)
          ?.get("node-addon-api")?.version,
        "7.1.1",
      );
      assert.equal(
        desktopPlan.requiredEdgesByParentKey
          .get(`objc-js@${[...(desktopPlan.versionsByPackage.get("objc-js") ?? [])][0]}`)
          ?.get("node-addon-api")?.version,
        "8.9.2",
      );
    }),
  );
});
