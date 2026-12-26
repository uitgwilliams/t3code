import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Config from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as DeskRuntime from "./DeskRuntime.ts";

it.effect("builds the Desk runtime when the service UID has no passwd entry", () =>
  Effect.gen(function* () {
    let lookedUpHome = false;
    const readHome = () => {
      lookedUpHome = true;
      throw Object.assign(new Error("uv_os_get_passwd returned ENOENT"), {
        code: "ERR_SYSTEM_ERROR",
        info: { code: "ENOENT" },
      });
    };
    const runtime = yield* DeskRuntime.DeskRuntime.pipe(
      Effect.provide(
        DeskRuntime.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Sqlite.layerMemory,
              Layer.succeed(DeskRuntime.ReadDeskAccountHome, readHome),
              Config.ServerConfig.layerTest(".", { prefix: "t3-desk-runtime-" }),
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(EnvironmentId.make("desk-runtime-test")),
              }),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    assert.isTrue(lookedUpHome);
    assert.isDefined(runtime.start);
  }),
);
