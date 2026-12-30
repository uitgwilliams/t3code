import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { it as effectIt } from "@effect/vitest";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { publicOpenCodeOrigin } from "../../testkit/OpenCodeProjectFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  deriveProviderInstanceConfigMap,
  layerProviderHost,
  layerSettingsWatcher,
} from "./ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

effectIt.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "the hydration host checks the live workspace origin and enrollment",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(home, "workspace");
      const directory = path.join(home, ".config", "uit-agent");
      const file = path.join(directory, "opencode-trials.json");
      const git = yield* VcsProcess.VcsProcess;
      const run = (args: ReadonlyArray<string>) =>
        git.run({
          operation: "hydration-test",
          command: "git",
          args,
          cwd,
          env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        });
      const enroll = (enrolledProjects: ReadonlyArray<ProjectId>) =>
        fs.writeFileString(
          file,
          JSON.stringify({
            schema: 1,
            enabled: false,
            killSwitch: true,
            trialEpoch: "epoch",
            enrolledProjects,
            allowGeneral: false,
            monthlyHeadroomStopPct: 10,
            peakWindowsEt: [],
            extraProtectedPathGlobs: [],
            arms: {},
          }),
        );
      yield* fs.makeDirectory(cwd);
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      yield* enroll([projectId]);
      yield* fs.chmod(file, 0o600);
      yield* run(["init"]);
      yield* run(["remote", "add", "origin", publicOpenCodeOrigin]);
      const dependencies = Layer.mergeAll(
        BackgroundPolicy.layer.pipe(
          Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
        ),
        ServerSecretStore.layer,
      ).pipe(
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(ServerConfig.layerTest(cwd, path.join(home, "state"))),
        Layer.provideMerge(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const host = yield* ProviderHost;
        const allowed = host.allowsWorkspaceRead!(ProviderDriverKind.make("opencode"), cwd);
        expect(yield* allowed).toBe(true);
        yield* run(["remote", "set-url", "origin", "https://github.com/example/another-repo"]);
        expect(yield* allowed).toBe(false);
        yield* run(["remote", "set-url", "origin", publicOpenCodeOrigin]);
        yield* enroll([ProjectId.make("another-project")]);
        expect(yield* allowed).toBe(true);
        yield* enroll([]);
        expect(yield* allowed).toBe(false);
        yield* enroll([projectId]);
        yield* fs.chmod(file, 0o644);
        expect(yield* allowed).toBe(false);
      }).pipe(
        Effect.provide(layerProviderHost.pipe(Layer.provide(dependencies))),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
    }).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});
