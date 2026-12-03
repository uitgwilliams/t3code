import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  readPnpmLockfile,
  resolveStageLockfilePlan,
  verifyStagedNodeModulesAgainstLockfile,
} from "./stage-lockfile.ts";

const writeManifest = Effect.fn("test.writeManifest")(function* (
  pkgDir: string,
  name: string,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(pkgDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(pkgDir, "package.json"),
    `${JSON.stringify({ name, version })}\n`,
  );
});

it.layer(NodeServices.layer)("stage-lockfile", (it) => {
  it.effect("separates multi-version transitive deps by parent edge and handles npm aliases", () =>
    Effect.gen(function* () {
      const plan = yield* resolveStageLockfilePlan({
        lockfile: {
          lockfileVersion: "9.0",
          importers: {
            "apps/server": {
              dependencies: {
                "node-pty": { specifier: "^1.2.0-beta.15", version: "1.2.0-beta.15" },
                "aliased-dep": { specifier: "npm:real-dep@^2.0.0", version: "real-dep@2.1.0" },
              },
            },
            "apps/desktop": {
              dependencies: {
                "electron-webauthn": {
                  specifier: "catalog:",
                  version: "1.3.1(typescript@6.0.3)",
                },
              },
            },
          },
          packages: {
            "node-pty@1.2.0-beta.15": { resolution: { integrity: "sha512-pty" } },
            "real-dep@2.1.0": { resolution: { integrity: "sha512-real" } },
            "node-addon-api@7.1.1": { resolution: { integrity: "sha512-addon7" } },
            "node-addon-api@8.9.2": { resolution: { integrity: "sha512-addon8" } },
            "electron-webauthn@1.3.1": {
              resolution: { integrity: "sha512-webauthn" },
              peerDependencies: { typescript: "^6.0.2" },
            },
            "objc-js@1.5.0": { resolution: { integrity: "sha512-objc" } },
          },
          snapshots: {
            "node-pty@1.2.0-beta.15": {
              dependencies: { "node-addon-api": "7.1.1" },
            },
            "real-dep@2.1.0": {},
            "node-addon-api@7.1.1": {},
            "node-addon-api@8.9.2": {},
            "electron-webauthn@1.3.1(typescript@6.0.3)": {
              dependencies: { typescript: "6.0.3" },
              optionalDependencies: { "objc-js": "1.5.0" },
            },
            "objc-js@1.5.0": {
              dependencies: { "node-addon-api": "8.9.2" },
            },
          },
        },
        sources: [
          { importer: "apps/server", dependencyNames: ["node-pty", "aliased-dep"] },
          { importer: "apps/desktop", dependencyNames: ["electron-webauthn"] },
        ],
        workspaceOverrides: {
          "dbus-next>usocket": "-",
          "node-addon-api": "^8.0.0",
          "unrelated-dev-dep": "1.0.0",
        },
        optionalPeerExtensions: {
          "electron-webauthn": { peerDependenciesMeta: { typescript: { optional: true } } },
        },
      });

      assert.deepStrictEqual(plan.directDependencies, {
        "node-pty": "1.2.0-beta.15",
        "aliased-dep": "npm:real-dep@2.1.0",
        "electron-webauthn": "1.3.1",
      });
      assert.deepStrictEqual(plan.overrides, {
        "dbus-next>usocket": "-",
        "unrelated-dev-dep": "1.0.0",
        "electron-webauthn@1.3.1>objc-js": "1.5.0",
        "node-pty@1.2.0-beta.15>node-addon-api": "7.1.1",
        "objc-js@1.5.0>node-addon-api": "8.9.2",
      });
      assert.isFalse(plan.versionsByPackage.has("typescript"));
      assert.deepStrictEqual([...(plan.versionsByPackage.get("node-addon-api") ?? [])].sort(), [
        "7.1.1",
        "8.9.2",
      ]);
    }),
  );

  it.effect("catches drifted and unexpected packages inside pnpm virtual stores (.pnpm)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stageDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-pnpm-verify-" });

      const plan = yield* resolveStageLockfilePlan({
        lockfile: {
          lockfileVersion: "9.0",
          importers: {
            "apps/server": {
              dependencies: {
                "transcribe-cpp": { specifier: "0.4.1", version: "0.4.1" },
              },
            },
          },
          packages: {
            "transcribe-cpp@0.4.1": { resolution: { integrity: "sha512-transcribe" } },
            "koffi@3.3.6": { resolution: { integrity: "sha512-koffi336" } },
          },
          snapshots: {
            "transcribe-cpp@0.4.1": { dependencies: { koffi: "3.3.6" } },
            "koffi@3.3.6": {},
          },
        },
        sources: [{ importer: "apps/server", dependencyNames: ["transcribe-cpp"] }],
      });

      const storeTranscribe = path.join(
        stageDir,
        "node_modules/.pnpm/transcribe-cpp@0.4.1/node_modules/transcribe-cpp",
      );
      const storeKoffi = path.join(stageDir, "node_modules/.pnpm/koffi@3.4.0/node_modules/koffi");
      const storeRogue = path.join(
        stageDir,
        "node_modules/.pnpm/typescript@6.0.3/node_modules/typescript",
      );
      yield* writeManifest(storeTranscribe, "transcribe-cpp", "0.4.1");
      yield* writeManifest(storeKoffi, "koffi", "3.4.0");
      yield* writeManifest(storeRogue, "typescript", "6.0.3");
      yield* fs.symlink(storeTranscribe, path.join(stageDir, "node_modules/transcribe-cpp"));

      const error = yield* verifyStagedNodeModulesAgainstLockfile({ stageDir, plan }).pipe(
        Effect.flip,
      );
      assert.equal(error._tag, "StageLockfileMismatchError");
      assert.include(error.message, "koffi");
      assert.include(error.message, "3.4.0");
      assert.include(error.message, "3.3.6");
      assert.include(error.message, "unexpected package typescript@6.0.3");
    }).pipe(Effect.scoped),
  );

  it.effect("catches tarball integrity mismatches in staged pnpm-lock.yaml", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stageDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-integrity-" });

      const plan = yield* resolveStageLockfilePlan({
        lockfile: {
          lockfileVersion: "9.0",
          importers: {
            "apps/server": {
              dependencies: {
                "transcribe-cpp": { specifier: "0.4.1", version: "0.4.1" },
              },
            },
          },
          packages: {
            "transcribe-cpp@0.4.1": { resolution: { integrity: "sha512-transcribe" } },
            "koffi@3.3.6": { resolution: { integrity: "sha512-expected-koffi" } },
          },
          snapshots: {
            "transcribe-cpp@0.4.1": { dependencies: { koffi: "3.3.6" } },
            "koffi@3.3.6": {},
          },
        },
        sources: [{ importer: "apps/server", dependencyNames: ["transcribe-cpp"] }],
      });

      yield* writeManifest(
        path.join(stageDir, "node_modules/transcribe-cpp"),
        "transcribe-cpp",
        "0.4.1",
      );
      yield* writeManifest(path.join(stageDir, "node_modules/koffi"), "koffi", "3.3.6");
      yield* fs.writeFileString(
        path.join(stageDir, "pnpm-lock.yaml"),
        `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      transcribe-cpp:
        specifier: 0.4.1
        version: 0.4.1
packages:
  transcribe-cpp@0.4.1:
    resolution: {integrity: sha512-transcribe}
  koffi@3.3.6:
    resolution: {integrity: sha512-tampered-koffi}
snapshots:
  transcribe-cpp@0.4.1:
    dependencies:
      koffi: 3.3.6
  koffi@3.3.6: {}
`,
      );

      const error = yield* verifyStagedNodeModulesAgainstLockfile({ stageDir, plan }).pipe(
        Effect.flip,
      );
      assert.equal(error._tag, "StageLockfileMismatchError");
      assert.include(error.message, "integrity mismatch for koffi@3.3.6");
    }).pipe(Effect.scoped),
  );

  it.effect("fails loudly when a requested importer is missing from pnpm-lock.yaml", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-missing-imp-" });
      const lockfilePath = path.join(dir, "pnpm-lock.yaml");
      yield* fs.writeFileString(
        lockfilePath,
        `lockfileVersion: '9.0'
importers:
  .: {}
packages: {}
snapshots: {}
`,
      );
      const error = yield* readPnpmLockfile(lockfilePath, ["apps/server"]).pipe(Effect.flip);
      assert.equal(error._tag, "StageLockfileParseError");
      assert.include(error.message, "apps/server");
    }).pipe(Effect.scoped),
  );
});
