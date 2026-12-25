import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import { OPENCODE_TRIAL_GO_API_KEY } from "./OpenCodeTrialConfig.ts";

function setTrialKey(value: string | undefined) {
  if (value === undefined) delete process.env[OPENCODE_TRIAL_GO_API_KEY];
  else process.env[OPENCODE_TRIAL_GO_API_KEY] = value;
}

function getTrialKey() {
  return process.env[OPENCODE_TRIAL_GO_API_KEY];
}

describe("resolveOpenCodeServerPassword", () => {
  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

describe("startOpenCodeServerProcess", () => {
  for (const failure of ["proxy", "backend"] as const) {
    it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
      `refuses a failed trial ${failure} without running OpenCode directly`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-trial-refusal-" });
          const binaryPath = path.join(cwd, "opencode");
          const marker = path.join(cwd, "uncontained-launch");
          const backend = path.join(cwd, "backend");
          const backendMarker = path.join(cwd, "backend-launch");
          yield* fs.writeFileString(binaryPath, `#!/bin/sh\ntouch "${marker}"\n`);
          yield* fs.chmod(binaryPath, 0o755);
          yield* fs.writeFileString(backend, `#!/bin/sh\ntouch "${backendMarker}"\nexit 17\n`);
          yield* fs.chmod(backend, 0o755);
          const occupied =
            failure === "proxy"
              ? yield* Effect.acquireRelease(
                  Effect.promise(
                    () =>
                      new Promise<NodeNet.Server>((resolve, reject) => {
                        const server = NodeNet.createServer();
                        server.once("error", reject);
                        server.listen(0, "127.0.0.1", () => resolve(server));
                      }),
                  ),
                  (server) =>
                    Effect.promise(
                      () => new Promise<void>((resolve) => server.close(() => resolve())),
                    ),
                )
              : undefined;
          const port = (occupied?.address() as NodeNet.AddressInfo | undefined)?.port;
          const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
          const error = yield* runtime
            .startOpenCodeServerProcess({
              binaryPath,
              directory: cwd,
              environment: { PATH: "/usr/bin:/bin" },
              ...(port === undefined ? {} : { port }),
              trialSandbox: {
                mode: "opencode-trial-ro",
                cwd,
                command: backend,
                argv: [],
                model: "opencode-go/deepseek-v4.1-flash",
                goCredential: Redacted.make("fixture"),
              },
            })
            .pipe(Effect.flip);
          expect(error.detail).toContain(
            failure === "proxy"
              ? "Could not establish OpenCode trial network."
              : "OpenCode trial sandbox exited before startup completed",
          );
          expect(yield* fs.exists(backendMarker)).toBe(failure === "backend");
          expect(yield* fs.exists(marker)).toBe(false);
        }).pipe(
          Effect.provide(
            OpenCodeRuntime.layer.pipe(
              Layer.provide(OpenCodeServerLedger.layerTest),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
    );
  }

  it.effect("gives a server started without a configured password a generated one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-password-" });
      const binaryPath = path.join(tempDir, "opencode");
      const receivedPath = path.join(tempDir, "received");
      yield* fs.writeFileString(
        binaryPath,
        [
          "#!/bin/sh",
          `printf '%s\\n%s\\n%s' "$OPENCODE_SERVER_PASSWORD" "\${${OPENCODE_TRIAL_GO_API_KEY}+set}" "$OPENCODE_TEST_SETTING" > "${receivedPath}"`,
          'echo "opencode server listening on http://127.0.0.1:4096"',
          "",
        ].join("\n"),
      );
      yield* fs.chmod(binaryPath, 0o755);

      const server = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({
            binaryPath,
            directory: tempDir,
            port: 4096,
            environment: {
              PATH: process.env.PATH,
              OPENCODE_SERVER_PASSWORD: "",
              [OPENCODE_TRIAL_GO_API_KEY]: "trial-fixture",
              OPENCODE_TEST_SETTING: "ordinary-fixture",
            },
            verify: () => Effect.succeed("1.0.0"),
          }),
        ),
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(
              Layer.succeed(
                OpenCodeServerLedger.OpenCodeServerLedger,
                OpenCodeServerLedger.OpenCodeServerLedger.of({
                  track: () => Effect.succeed(Effect.void),
                }),
              ),
            ),
          ),
        ),
      );

      expect(server.serverPassword).toMatch(/^[\w-]{43}$/);
      expect(yield* fs.readFileString(receivedPath)).toBe(
        `${server.serverPassword}\n\nordinary-fixture`,
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("runOpenCodeCommand", () => {
  it.live("removes the trial credential from explicit and inherited environments", () =>
    Effect.gen(function* () {
      const previous = getTrialKey();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          setTrialKey("fixture");
        }),
        () =>
          Effect.sync(() => {
            setTrialKey(previous);
          }),
      );
      const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
      for (const environment of [
        undefined,
        { PATH: "/usr/bin:/bin", [OPENCODE_TRIAL_GO_API_KEY]: "fixture" },
      ]) {
        const result = yield* runtime.runOpenCodeCommand({
          binaryPath: process.execPath,
          args: [
            "-e",
            `process.stdout.write(String(Object.keys(process.env).some(k => k.toUpperCase() === '${OPENCODE_TRIAL_GO_API_KEY}')))`,
          ],
          ...(environment === undefined ? {} : { environment }),
        });
        expect(result.stdout).toBe("false");
      }
    }).pipe(
      Effect.provide(
        OpenCodeRuntime.layer.pipe(
          Layer.provide(OpenCodeServerLedger.layerTest),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
