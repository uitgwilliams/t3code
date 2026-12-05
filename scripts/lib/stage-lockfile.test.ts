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
  it.effect(
    "builds a pruned lockfile preserving multi-version parent edges, aliases, and stripped optional peers",
    () =>
      Effect.gen(function* () {
        const plan = yield* resolveStageLockfilePlan({
          lockfile: {
            lockfileVersion: "9.0",
            patchedDependencies: {
              "node-pty@1.2.0-beta.15": "deadbeef",
            },
            importers: {
              "apps/server": {
                dependencies: {
                  "node-pty": {
                    specifier: "^1.2.0-beta.15",
                    version: "1.2.0-beta.15(patch_hash=deadbeef)",
                  },
                  "aliased-dep": { specifier: "npm:real-dep@^2.0.0", version: "real-dep@2.1.0" },
                },
              },
              "apps/desktop": {
                dependencies: {
                  "electron-webauthn": {
                    specifier: "catalog:",
                    version: "1.3.1(typescript@6.0.3)",
                  },
                  electron: { specifier: "44.10.1", version: "44.10.1" },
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
              "objc-js@1.5.0": { resolution: { integrity: "sha512-objc" }, os: ["darwin"] },
              "electron@44.10.1": { resolution: { integrity: "sha512-electron" } },
            },
            snapshots: {
              "node-pty@1.2.0-beta.15(patch_hash=deadbeef)": {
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
              "electron@44.10.1": {},
            },
          },
          sources: [
            { importer: "apps/server", dependencyNames: ["node-pty", "aliased-dep"] },
            { importer: "apps/desktop", dependencyNames: ["electron-webauthn"] },
          ],
          devSources: [{ importer: "apps/desktop", dependencyNames: ["electron"] }],
          workspaceOverrides: { "dbus-next>usocket": "-" },
          workspacePatchedDependencies: {
            "node-pty@1.2.0-beta.15": "patches/node-pty@1.2.0-beta.15.patch",
            "unused@1.0.0": "patches/unused@1.0.0.patch",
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
        assert.deepStrictEqual(plan.devDependencies, { electron: "44.10.1" });
        assert.deepStrictEqual(plan.stagePatchedDependencies, {
          "node-pty@1.2.0-beta.15": "patches/node-pty@1.2.0-beta.15.patch",
        });
        assert.isFalse(plan.versionsByPackage.has("typescript"));
        assert.isFalse(plan.versionsByPackage.has("electron"));
        assert.equal(
          plan.requiredEdgesByParentKey.get("node-pty@1.2.0-beta.15")?.get("node-addon-api")
            ?.version,
          "7.1.1",
        );
        assert.equal(
          plan.requiredEdgesByParentKey.get("objc-js@1.5.0")?.get("node-addon-api")?.version,
          "8.9.2",
        );
      }),
  );

  // Blocker 1 regression: one parent resolving to another parent's locked version must fail.
  it.effect(
    "fails when one parent resolves to another parent's locked version on disk (hoisted or .pnpm)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stageDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-cross-parent-" });

        const plan = yield* resolveStageLockfilePlan({
          lockfile: {
            lockfileVersion: "9.0",
            importers: {
              "apps/server": {
                dependencies: {
                  "node-pty": { specifier: "1.2.0-beta.15", version: "1.2.0-beta.15" },
                },
              },
              "apps/desktop": {
                dependencies: {
                  "objc-js": { specifier: "1.5.0", version: "1.5.0" },
                },
              },
            },
            packages: {
              "node-pty@1.2.0-beta.15": { resolution: { integrity: "sha512-pty" } },
              "objc-js@1.5.0": { resolution: { integrity: "sha512-objc" } },
              "node-addon-api@7.1.1": { resolution: { integrity: "sha512-addon7" } },
              "node-addon-api@8.9.2": { resolution: { integrity: "sha512-addon8" } },
            },
            snapshots: {
              "node-pty@1.2.0-beta.15": { dependencies: { "node-addon-api": "7.1.1" } },
              "objc-js@1.5.0": { dependencies: { "node-addon-api": "8.9.2" } },
              "node-addon-api@7.1.1": {},
              "node-addon-api@8.9.2": {},
            },
          },
          sources: [
            { importer: "apps/server", dependencyNames: ["node-pty"] },
            { importer: "apps/desktop", dependencyNames: ["objc-js"] },
          ],
        });

        // Both 7.1.1 and 8.9.2 are in the closure, but node-pty resolves to objc-js's 8.9.2.
        yield* writeManifest(
          path.join(stageDir, "node_modules/node-pty"),
          "node-pty",
          "1.2.0-beta.15",
        );
        yield* writeManifest(path.join(stageDir, "node_modules/objc-js"), "objc-js", "1.5.0");
        yield* writeManifest(
          path.join(stageDir, "node_modules/node-addon-api"),
          "node-addon-api",
          "8.9.2",
        );
        yield* fs.writeFileString(path.join(stageDir, "pnpm-lock.yaml"), plan.lockfileYaml);

        const error = yield* verifyStagedNodeModulesAgainstLockfile({ stageDir, plan }).pipe(
          Effect.flip,
        );
        assert.equal(error._tag, "StageLockfileMismatchError");
        assert.include(error.message, "node-pty@1.2.0-beta.15");
        assert.include(error.message, "node-addon-api@8.9.2");
        assert.include(error.message, "expected node-addon-api@7.1.1");
      }).pipe(Effect.scoped),
  );

  // Blocker 2 regression: dropping a required edge or expected integrity from staged lockfile must fail.
  it.effect(
    "fails when staged pnpm-lock.yaml drops a required edge or omits expected integrity",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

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

        // Case A: required edge `koffi` dropped from transcribe-cpp@0.4.1 snapshot.
        const droppedEdgeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-drop-edge-" });
        yield* writeManifest(
          path.join(droppedEdgeDir, "node_modules/transcribe-cpp"),
          "transcribe-cpp",
          "0.4.1",
        );
        yield* writeManifest(path.join(droppedEdgeDir, "node_modules/koffi"), "koffi", "3.3.6");
        yield* fs.writeFileString(
          path.join(droppedEdgeDir, "pnpm-lock.yaml"),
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
snapshots:
  transcribe-cpp@0.4.1: {}
`,
        );
        const edgeError = yield* verifyStagedNodeModulesAgainstLockfile({
          stageDir: droppedEdgeDir,
          plan,
        }).pipe(Effect.flip);
        assert.equal(edgeError._tag, "StageLockfileMismatchError");
        assert.include(edgeError.message, "missing required dependency 'koffi'");

        // Case B: expected integrity omitted for koffi@3.3.6.
        const droppedIntegrityDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-stage-drop-integrity-",
        });
        yield* writeManifest(
          path.join(droppedIntegrityDir, "node_modules/transcribe-cpp"),
          "transcribe-cpp",
          "0.4.1",
        );
        yield* writeManifest(
          path.join(droppedIntegrityDir, "node_modules/koffi"),
          "koffi",
          "3.3.6",
        );
        yield* fs.writeFileString(
          path.join(droppedIntegrityDir, "pnpm-lock.yaml"),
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
    resolution: {}
snapshots:
  transcribe-cpp@0.4.1:
    dependencies:
      koffi: 3.3.6
  koffi@3.3.6: {}
`,
        );
        const integrityError = yield* verifyStagedNodeModulesAgainstLockfile({
          stageDir: droppedIntegrityDir,
          plan,
        }).pipe(Effect.flip);
        assert.equal(integrityError._tag, "StageLockfileMismatchError");
        assert.include(integrityError.message, "integrity mismatch for koffi@3.3.6");
        assert.include(integrityError.message, "<missing>");
      }).pipe(Effect.scoped),
  );

  // Blocker 3 regression: an unpatched copy of a locked version must fail.
  it.effect("fails when a patched dependency resolves to an unpatched copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stageDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-unpatched-" });

      const plan = yield* resolveStageLockfilePlan({
        lockfile: {
          lockfileVersion: "9.0",
          patchedDependencies: {
            "node-pty@1.2.0-beta.15": "abc123",
          },
          importers: {
            "apps/server": {
              dependencies: {
                "node-pty": {
                  specifier: "1.2.0-beta.15",
                  version: "1.2.0-beta.15(patch_hash=abc123)",
                },
              },
            },
          },
          packages: {
            "node-pty@1.2.0-beta.15": { resolution: { integrity: "sha512-pty" } },
          },
          snapshots: {
            "node-pty@1.2.0-beta.15(patch_hash=abc123)": {},
          },
        },
        sources: [{ importer: "apps/server", dependencyNames: ["node-pty"] }],
        workspacePatchedDependencies: {
          "node-pty@1.2.0-beta.15": "patches/node-pty@1.2.0-beta.15.patch",
        },
      });

      yield* writeManifest(
        path.join(stageDir, "node_modules/node-pty"),
        "node-pty",
        "1.2.0-beta.15",
      );
      yield* fs.writeFileString(
        path.join(stageDir, "node_modules/.modules.yaml"),
        `hoistedLocations:\n  node-pty@1.2.0-beta.15:\n    - node_modules/node-pty\n`,
      );
      yield* fs.writeFileString(
        path.join(stageDir, "pnpm-lock.yaml"),
        `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      node-pty:
        specifier: 1.2.0-beta.15
        version: 1.2.0-beta.15
packages:
  node-pty@1.2.0-beta.15:
    resolution: {integrity: sha512-pty}
snapshots:
  node-pty@1.2.0-beta.15: {}
`,
      );

      const error = yield* verifyStagedNodeModulesAgainstLockfile({ stageDir, plan }).pipe(
        Effect.flip,
      );
      assert.equal(error._tag, "StageLockfileMismatchError");
      assert.include(error.message, "patch_hash=abc123");
      assert.include(error.message, "patchedDependencies mismatch");
    }).pipe(Effect.scoped),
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
      yield* fs.symlink(
        storeKoffi,
        path.join(stageDir, "node_modules/.pnpm/transcribe-cpp@0.4.1/node_modules/koffi"),
      );
      yield* fs.symlink(storeTranscribe, path.join(stageDir, "node_modules/transcribe-cpp"));
      yield* fs.writeFileString(path.join(stageDir, "pnpm-lock.yaml"), plan.lockfileYaml);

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
