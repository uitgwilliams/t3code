import * as HostProcess from "@t3tools/shared/HostProcess";
// oxlint-disable effecttsgo/node-builtin-import -- The service account home comes from the operating system, independently of HOME.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  DeskAdvanceGeneration,
  DeskBootstrapFence,
  DeskIssueReservationGrant,
  DeskReadFence,
  DeskRelayMethods,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as EffectConfig from "effect/Config";
import type * as Scope from "effect/Scope";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import * as Config from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { readDeskAdmission } from "./DeskAdmission.ts";
import * as Closure from "./DeskClosure.ts";
import { DeskError } from "./DeskError.ts";
import * as Fence from "./DeskFence.ts";
import * as Evidence from "./DeskProviderEvidence.ts";
import * as Relay from "./DeskRelay.ts";
import { startDeskRelaySocket } from "./DeskRelaySocket.ts";
import * as Authority from "./DeskReservationAuthority.ts";
import { makeDeskRouterBridge } from "./DeskRouterBridge.ts";

type CardHandoff = (
  ...input: Parameters<ReturnType<typeof makeDeskRouterBridge>["cardHandoff"]>
) => Effect.Effect<
  Awaited<ReturnType<ReturnType<typeof makeDeskRouterBridge>["cardHandoff"]>>,
  DeskError
>;

export class DeskRuntime extends Context.Service<
  DeskRuntime,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    readonly cardHandoff: CardHandoff;
  }
>()("t3/desk/DeskRuntime") {}

const options = { onExcessProperty: "error" } as const;
const getFence = Schema.decodeUnknownSync(DeskReadFence, options);
const bootstrap = Schema.decodeUnknownSync(DeskBootstrapFence, options);
const advance = Schema.decodeUnknownSync(DeskAdvanceGeneration, options);
const grant = Schema.decodeUnknownSync(DeskIssueReservationGrant, options);
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Config.ServerConfig;
    const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const environmentId = yield* identity.getEnvironmentId;
    const serverInstanceId = NodeCrypto.randomUUID();
    const home = NodeOS.userInfo().homedir;
    const policy = () => readDeskAdmission(home);
    const bridge = makeDeskRouterBridge(
      NodePath.join(home, ".local", "bin", "uit-desk"),
      environmentId,
      serverInstanceId,
    );
    const base = Layer.merge(
      Fence.layer(environmentId),
      Evidence.layer(environmentId, serverInstanceId),
    );
    const services = Layer.merge(
      Authority.layer({ environmentId, serverInstanceId, policy }),
      Closure.layer({
        environmentId,
        bridge,
        hasProject: (project) => policy()?.hasProject(project),
      }),
    ).pipe(Layer.provideMerge(base));
    const runtimeServices = Relay.layer({ environmentId, policy }).pipe(
      Layer.provideMerge(services),
    );

    return Layer.effect(
      DeskRuntime,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fence = yield* Fence.DeskFence;
        const evidence = yield* Evidence.DeskProviderEvidence;
        const authority = yield* Authority.DeskReservationAuthority;
        const closure = yield* Closure.DeskClosure;
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const dispatch = ({ method, params }: Record<string, unknown>) => {
          let operation: Effect.Effect<unknown, DeskError | SqlError>;
          try {
            switch (method) {
              case DeskRelayMethods.getFence:
                getFence(params);
                operation = fence
                  .read()
                  .pipe(Effect.map((row) => ({ fence: row, serverInstanceId })));
                break;
              case DeskRelayMethods.bootstrapFence:
                operation = fence.bootstrap(bootstrap(params));
                break;
              case DeskRelayMethods.advanceGeneration: {
                const input = advance(params);
                operation = sql.withTransaction(
                  Effect.gen(function* () {
                    if (
                      input.idempotencyKey.startsWith("recover:") &&
                      policy()?.canRecover !== true
                    ) {
                      return yield* new DeskError({ code: "desk_generation_mismatch" });
                    }
                    return yield* fence.advance(input);
                  }),
                );
                break;
              }
              case DeskRelayMethods.issueReservationGrant:
                operation = authority.issue(grant(params));
                break;
              default:
                return Promise.resolve({ error: "invalid_request" });
            }
          } catch {
            return Promise.resolve({ error: "invalid_request" });
          }
          return run(
            operation.pipe(
              Effect.map((result) => ({ result })),
              Effect.catchTags({
                DeskError: ({ code }) => Effect.succeed({ error: code }),
                SqlError: () => Effect.succeed({ error: "storage_error" }),
              }),
            ),
          );
        };

        const start = Effect.gen(function* () {
          const platform = yield* HostProcess.Platform;
          if (platform !== "linux" && platform !== "darwin") return;
          const runtimeDir = yield* EffectConfig.option(EffectConfig.String("XDG_RUNTIME_DIR"));
          yield* authority.revokePreviousBoot;
          yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () =>
                startDeskRelaySocket({
                  stateDir: config.stateDir,
                  runtimeDir: Option.getOrUndefined(runtimeDir),
                  environmentId,
                  serverInstanceId,
                  dispatch,
                }),
              catch: (cause) => new DeskError({ code: "storage_error", cause }),
            }),
            (endpoint) => Effect.promise(endpoint.close),
          );
          yield* Effect.gen(function* () {
            let nextSweep = 0;
            for (;;) {
              yield* Effect.gen(function* () {
                yield* evidence.expire;
                yield* closure.scan();
                const now = yield* Clock.currentTimeMillis;
                if (now >= nextSweep) {
                  yield* closure.sweep();
                  nextSweep = now + 3_600_000;
                }
              }).pipe(Effect.catch(() => Effect.logWarning("Desk closure pass failed")));
              yield* Effect.sleep("30 seconds");
            }
          }).pipe(Effect.forkScoped);
        }).pipe(Effect.catch(() => Effect.logWarning("Desk relay socket is unavailable")));

        const cardHandoff: CardHandoff = Effect.fn("DeskRuntime.cardHandoff")(
          function* (input, spec) {
            if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
              return yield* new DeskError({ code: "storage_error" });
            }
            const live = yield* fence.read();
            if (live.deskGeneration === 0)
              return yield* new DeskError({ code: "desk_fence_unavailable" });
            if (
              live.environmentId !== environmentId ||
              live.deskGeneration !== input.deskGeneration
            ) {
              return yield* new DeskError({ code: "desk_generation_mismatch" });
            }
            return yield* Effect.promise(() => bridge.cardHandoff(input, spec));
          },
        );
        return DeskRuntime.of({ start, cardHandoff });
      }),
    ).pipe(Layer.provideMerge(runtimeServices));
  }),
);
