import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment({ isPackaged: true });

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.g3/userdata");
    }),
  );

  it.effect(
    "drops the stage suffix from packaged display names while preserving update channels",
    () =>
      Effect.gen(function* () {
        const nightly = yield* makeEnvironment({
          isPackaged: true,
          appVersion: "0.1.14-nightly.20261206.1000029",
        });
        const release = yield* makeEnvironment({
          isPackaged: true,
          appVersion: "0.1.14",
        });
        const development = yield* makeEnvironment(
          { isPackaged: false, appVersion: "0.1.14-nightly.20261206.1000029" },
          { VITE_DEV_SERVER_URL: "http://localhost:5173" },
        );

        assert.equal(nightly.displayName, "G3 Code");
        assert.equal(nightly.branding.stageLabel, "Nightly");
        assert.equal(nightly.defaultDesktopSettings.updateChannel, "nightly");
        assert.equal(release.displayName, "G3 Code");
        assert.equal(release.branding.stageLabel, "Beta");
        assert.equal(release.defaultDesktopSettings.updateChannel, "latest");
        assert.equal(development.displayName, "G3 Code (Dev)");
        assert.equal(development.branding.stageLabel, "Dev");
      }),
  );
});
