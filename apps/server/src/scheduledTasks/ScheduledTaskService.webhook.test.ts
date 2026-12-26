// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsData } from "@t3tools/contracts/settings";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { decodeHeldRoute } from "./strictTimerRecovery.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

const waitForSpan = <A, E, R>(work: Effect.Effect<A, E, R>, name: string) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === name) Deferred.doneUnsafe(done, Effect.void);
        };
        return span;
      },
    });
    const result = yield* work.pipe(Effect.withTracer(tracer));
    yield* Deferred.await(done);
    return result;
  });

const drainPendingDispatch = (workers: Map<string, Effect.Effect<void>>) =>
  waitForSpan(workers.get("webhook-coalescing")!, "ScheduledTaskService.dispatchPendingWebhook");

type LaunchInput = ThreadLaunchService.ThreadLaunchInput;

const webhookTaskInput = (overrides: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    id: "scheduled-task:hook",
    title: "Review PRs",
    prompt: "Review this PR: {{body.pull_request.url}}",
    enabled: true,
    schedule: { type: "webhook" },
    projectId: "project-webhook",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });

const pullRequestBody = new TextEncoder().encode(
  JSON.stringify({ pull_request: { url: "https://github.com/org/repo/pull/45" } }),
);

const requestFor = (
  task: { readonly id: string; readonly webhook?: { readonly path: string } | undefined },
  overrides: Partial<ScheduledTaskService.WebhookTriggerRequest> = {},
): ScheduledTaskService.WebhookTriggerRequest => ({
  hookId: task.id,
  token: task.webhook?.path.split("/").at(-1) ?? "",
  method: "POST",
  path: `/api/hooks/${task.id}`,
  query: "",
  headers: { "content-type": "application/json" },
  body: pullRequestBody,
  bodyText: new TextDecoder().decode(pullRequestBody),
  ...overrides,
});

const withService = <A, E>(
  body: (input: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly launches: Queue.Queue<LaunchInput>;
    readonly sql: SqlClient.SqlClient;
    readonly secretsByRef: Map<string, string>;
  }) => Effect.Effect<A, E, never>,
  options: {
    readonly failLaunches?: { remaining: number };
    readonly launchCause?: Cause.Cause<never>;
    readonly gate?: Deferred.Deferred<void>;
    readonly onWebhookOriginRead?: Effect.Effect<void>;
    readonly sql?: SqlClient.SqlClient;
    readonly workers?: Map<string, Effect.Effect<void>>;
    readonly policy?: ManagedPolicyDocument;
    readonly settings?: DeepPartial<ServerSettingsData>;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly spawner?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  } = {},
) =>
  Effect.gen(function* () {
    const launches = yield* Queue.unbounded<LaunchInput>();
    const secretsByRef = new Map<string, string>();

    const emptyRegistry = yield* ProviderRegistry.ProviderRegistry.pipe(
      Effect.provide(ProviderRegistry.layerEmpty),
    );
    const childProcessSpawner =
      options.spawner === undefined
        ? undefined
        : yield* ChildProcessSpawner.ChildProcessSpawner.pipe(Effect.provide(options.spawner));

    const serviceLayer = makeScheduledTaskServiceLayer({
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(childProcessSpawner === undefined ? {} : { childProcessSpawner }),
      providerRegistry: {
        ...emptyRegistry,
        getProviders: Effect.succeed(options.providers ?? []),
      },
      ...(options.sql === undefined ? {} : { sql: options.sql }),
      ...(options.policy === undefined ? {} : { policy: options.policy }),
      ...(options.workers === undefined
        ? {}
        : {
            scheduler: {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  options.workers!.set(
                    name,
                    work.pipe(Effect.provideContext(context), Effect.orDie),
                  );
                }),
            },
          }),
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
        launch: (input) =>
          Effect.suspend(() => {
            const threadId = ThreadId.make("thread-1");
            return Queue.offer(launches, input).pipe(
              Effect.andThen(options.gate ? Deferred.await(options.gate) : Effect.void),
              Effect.andThen(
                Effect.sync(() => {
                  if (options.failLaunches && options.failLaunches.remaining-- > 0)
                    throw new Error("injected start failure");
                }),
              ),
              Effect.andThen(
                options.launchCause ? Effect.failCause(options.launchCause) : Effect.void,
              ),
              Effect.as(makeStubLaunchResult(threadId, input, false)),
            );
          }),
      }),
      decorateSecretRequests: (real) => ({
        ...real,
        consume: ({ ref }) => {
          const value = secretsByRef.get(ref);
          secretsByRef.delete(ref);
          return value === undefined
            ? Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }))
            : Effect.succeed(value);
        },
      }),
    }).pipe(
      Layer.provide(
        Layer.succeed(
          ScheduledTaskService.ScheduledTaskWebhookOrigin,
          (options.onWebhookOriginRead ?? Effect.void).pipe(Effect.as({ relayHookBaseUrl: null })),
        ),
      ),
    );

    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      return yield* body({ service, launches, sql, secretsByRef });
    }).pipe(Effect.provide(Layer.fresh(serviceLayer)));
  });

it.effect("dispatches exactly the rendered prompt and logs the delivery", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      assert.equal(task.nextRunAt, null);
      assert.isDefined(task.webhook);
      assert.isTrue(task.webhook!.path.startsWith("/api/hooks/scheduled-task%3Ahook/"));
      assert.equal(task.webhook!.url, null);

      const result = yield* service.triggerWebhook(requestFor(task));
      assert.equal(result._tag, "accepted");
      const launched = yield* Queue.take(launches);
      const framed =
        /^Review this PR: <(webhook-data-[0-9a-f]{12})>https:\/\/github\.com\/org\/repo\/pull\/45<\/\1>\n\nText between <\1> and <\/\1> was copied from the webhook request\./;
      const frame = framed.exec(launched.initialMessage?.text ?? "")?.[1];
      assert.isDefined(frame);
      assert.equal(
        launched.commandId,
        `scheduled-task:${task.id}:webhook:${result._tag === "accepted" ? result.deliveryId : ""}`,
      );

      const { deliveries } = yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      });
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]?.outcome, "accepted");
      const { delivery } = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: deliveries[0]!.id,
      });
      assert.equal(delivery.body, new TextDecoder().decode(pullRequestBody));
      assert.equal(delivery.renderedPrompt, launched.initialMessage?.text);
      const {
        query: _query,
        headers: _headers,
        body: _body,
        bodyTruncated: _bodyTruncated,
        renderedPrompt: _renderedPrompt,
        ...summary
      } = delivery;
      assert.deepEqual(deliveries[0], summary);

      yield* service.triggerWebhook(requestFor(task));
      const next = framed.exec((yield* Queue.take(launches)).initialMessage?.text ?? "")?.[1];
      assert.isDefined(next);
      assert.notEqual(next, frame);
    }),
  ),
);

it("builds the relay hook URL from the managed tunnel's key, never the environment id", () => {
  const relayUrl = "https://relay.example.com/";
  assert.equal(
    ScheduledTaskService.relayHookBaseUrl({
      relayUrl,
      tunnelName: "t3coderelay-managedendpoint-dev-julius-0123456789abcdef",
    }),
    "https://relay.example.com/v1/hooks/0123456789abcdef",
  );
  for (const tunnelName of [undefined, "t3coderelay-managedendpoint", "x-0123456789ABCDEF"]) {
    assert.isNull(ScheduledTaskService.relayHookBaseUrl({ relayUrl, tunnelName }));
  }
});

it.effect("answers not found for a wrong token or unknown hook without logging", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const wrongToken = yield* service.triggerWebhook(requestFor(task, { token: "nope" }));
      assert.equal(wrongToken._tag, "not_found");
      const unknown = yield* service.triggerWebhook(requestFor(task, { hookId: "missing" }));
      assert.equal(unknown._tag, "not_found");
      assert.equal(
        (yield* service.listWebhookDeliveries({ id: task.id, acceptAnyOutcome: true })).deliveries
          .length,
        0,
      );
    }),
  ),
);

it.effect("rotating the token retires the old URL and saving keeps it", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const input = yield* webhookTaskInput();
      const { task } = yield* service.upsert(input);
      const saved = yield* service.upsert(yield* webhookTaskInput({ title: "Renamed" }));
      assert.equal(saved.task.webhook?.path, task.webhook?.path);

      const rotated = yield* service.rotateWebhookToken({ id: task.id });
      assert.notEqual(rotated.task.webhook?.path, task.webhook?.path);
      assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "not_found");
      assert.equal((yield* service.triggerWebhook(requestFor(rotated.task)))._tag, "accepted");
    }),
  ),
);

it.effect("checks the configured signature and keeps the secret write-only", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: {
              header: "X-Hub-Signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret: "s3cret",
            },
          },
        }),
      );
      assert.deepEqual(task.schedule, {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
        maxDeliveryAgeMinutes: null,
      });
      assert.isTrue(task.webhook?.hasSecret);

      const unsigned = yield* service.triggerWebhook(requestFor(task));
      assert.equal(unsigned._tag, "rejected_signature");

      const signature = `sha256=${NodeCrypto.createHmac("sha256", "s3cret").update(pullRequestBody).digest("hex")}`;
      const signed = yield* service.triggerWebhook(
        requestFor(task, {
          headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        }),
      );
      assert.equal(signed._tag, "accepted");

      const resaved = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
          },
        }),
      );
      assert.isTrue(resaved.task.webhook?.hasSecret);

      const outcomes = (yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      })).deliveries.map((delivery) => [delivery.outcome, delivery.signatureVerified]);
      assert.deepEqual(outcomes.toSorted(), [
        ["accepted", true],
        ["rejected_signature", false],
      ]);
    }),
  ),
);

it.effect("a policy without webhook tasks keeps existing ones but refuses saves and requests", () =>
  withService(({ service, sql }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const timer = yield* webhookTaskInput({
        id: "scheduled-task:timer",
        schedule: { type: "interval", everyMs: 3_600_000 },
      });
      yield* withService(
        ({ service, launches }) =>
          Effect.gen(function* () {
            const blocked = "Example Corp's policy does not allow webhook tasks.";
            const listed = (yield* service.list()).tasks.find(({ id }) => id === task.id);
            assert.equal(listed?.blockedByPolicy, blocked);
            assert.isTrue(listed?.enabled);

            const refused = yield* service.upsert(yield* webhookTaskInput()).pipe(Effect.flip);
            assert.equal(refused.message, blocked);
            const created = yield* service
              .upsert(yield* webhookTaskInput({ id: "scheduled-task:new-hook" }))
              .pipe(Effect.flip);
            assert.equal(created.message, blocked);

            // Turned off, it can still be edited, but not turned back on.
            yield* service.setEnabled({ id: task.id, enabled: false });
            yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
            const reenabled = yield* service
              .setEnabled({ id: task.id, enabled: true })
              .pipe(Effect.flip);
            assert.equal(reenabled.message, blocked);

            const result = yield* service.triggerWebhook(requestFor(task));
            assert.equal(result._tag, "blocked_by_policy");
            assert.equal(yield* Queue.size(launches), 0);
            assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_deliveries`).length, 0);

            // Timer tasks are unaffected, including a webhook task switched to a timer.
            assert.isUndefined((yield* service.upsert(timer)).task.blockedByPolicy);
            const switched = yield* service.upsert(
              yield* webhookTaskInput({ schedule: { type: "interval", everyMs: 3_600_000 } }),
            );
            assert.isUndefined(switched.task.blockedByPolicy);
          }),
        {
          sql,
          policy: {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { webhookTasks: false },
          },
        },
      );
    }),
  ),
);

it.effect("logs but does not run deliveries to a disabled task, and refuses run now", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "disabled");
      assert.equal(yield* Queue.size(launches), 0);
      const runNow = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(runNow.message, "Webhook tasks run when their URL receives a request.");
    }),
  ),
);

it.effect("keeps credential headers and query values out of the delivery log", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      yield* service.triggerWebhook(
        requestFor(task, {
          query: "page=2&api_key=k",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sender-token",
            "x-webhook-key": "k",
            "x-github-event": "push",
          },
        }),
      );
      const [summary] = (yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      })).deliveries;
      const { delivery } = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: summary!.id,
      });
      assert.equal(delivery.query, "page=2&api_key=[redacted]");
      assert.equal(delivery.headers.authorization, "[redacted]");
      assert.equal(delivery.headers["x-webhook-key"], "[redacted]");
      assert.equal(delivery.headers["x-github-event"], "push");
    }),
  ),
);

it.effect("a delivery queued behind a run does not start once the task is paused", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const deliveryReleased = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "ScheduledTaskService.releaseFailedDelivery") {
            Deferred.doneUnsafe(deliveryReleased, Effect.void);
          }
        };
        return span;
      },
    });
    yield* withService(
      ({ service, launches }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(yield* webhookTaskInput());
          yield* service.triggerWebhook(requestFor(task));
          const queued = yield* service.triggerWebhook(requestFor(task));
          yield* Queue.take(launches);
          yield* service.setEnabled({ id: task.id, enabled: false });
          yield* Deferred.succeed(gate, undefined);
          const deliveryId = queued._tag === "accepted" ? queued.deliveryId : undefined;
          yield* Deferred.await(deliveryReleased);
          const delivery = (yield* service.getWebhookDelivery({
            id: task.id,
            deliveryId: deliveryId!,
          })).delivery;
          assert.equal(delivery.outcome, "dispatch_failed");
          assert.equal(delivery.error, "The task was paused before this delivery ran.");
          assert.equal(yield* Queue.size(launches), 0);
        }),
      { gate },
    ).pipe(Effect.withTracer(tracer));
  }),
);

it.effect("a held request already delivered directly runs only once", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const direct = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-1" }),
      );
      const replayed = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-1", receivedAt: "2026-10-04T10:00:00.000Z" }),
      );
      assert.equal(direct._tag, "accepted");
      assert.deepEqual(replayed, { ...direct, outcome: "duplicate" } as typeof replayed);
      yield* Queue.take(launches);
      const logged = (yield* service.listWebhookDeliveries({ id: task.id, acceptAnyOutcome: true }))
        .deliveries;
      assert.equal(logged.length, 1);
    }),
  ),
);

const githubSignature = (secret: string) =>
  `sha256=${NodeCrypto.createHmac("sha256", secret).update(pullRequestBody).digest("hex")}`;

it.effect("a signature can take the user's secret by ref, which works only once", () =>
  withService(({ service, launches, secretsByRef }) =>
    Effect.gen(function* () {
      secretsByRef.set("secret-ref:00000000000000000000000000000001", "github-secret");
      const githubSchedule = (secretRef: string) => ({
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secretRef },
      });
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: githubSchedule("secret-ref:00000000000000000000000000000001"),
        }),
      );
      assert.isTrue(task.webhook!.hasSecret);
      const signed = yield* service.triggerWebhook(
        requestFor(task, {
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": githubSignature("github-secret"),
          },
        }),
      );
      assert.equal(signed._tag, "accepted");
      yield* Queue.take(launches);

      const reused = yield* service
        .upsert(
          yield* webhookTaskInput({
            id: "scheduled-task:other",
            schedule: githubSchedule("secret-ref:00000000000000000000000000000001"),
          }),
        )
        .pipe(Effect.flip);
      assert.include(reused.message, "already used");
    }),
  ),
);

it.effect("dedupes replay keys per task, persists them, and expires them after seven days", () =>
  withService(
    ({ service, launches, sql }) =>
      Effect.gen(function* () {
        const schedule = { type: "webhook", dedupe: { replayKey: "{{headers.delivery-id}}" } };
        const { task } = yield* service.upsert(yield* webhookTaskInput({ schedule }));
        const request = requestFor(task, { headers: { "delivery-id": "A" } });
        const first = yield* service.triggerWebhook(request);
        assert.equal(first._tag === "accepted" && first.outcome, "accepted");
        yield* Queue.take(launches);
        const replay = yield* service.triggerWebhook(request);
        assert.equal(replay._tag === "accepted" && replay.outcome, "duplicate");
        assert.equal(yield* Queue.size(launches), 0);
        const other = yield* service.upsert(
          yield* webhookTaskInput({ id: "scheduled-task:other", schedule }),
        );
        yield* service.triggerWebhook(requestFor(other.task, { headers: request.headers }));
        yield* Queue.take(launches);
        yield* withService(
          ({ service: restarted }) =>
            Effect.gen(function* () {
              const replay = yield* restarted.triggerWebhook(request);
              assert.equal(replay._tag === "accepted" && replay.outcome, "duplicate");
            }),
          { sql, workers: new Map() },
        );
        yield* TestClock.adjust("7 days");
        const expired = yield* service.triggerWebhook(request);
        assert.equal(expired._tag === "accepted" && expired.outcome, "accepted");
        yield* Queue.take(launches);
        assert.include(
          (yield* service.listWebhookDeliveries({
            id: task.id,
            acceptAnyOutcome: true,
          })).deliveries.map((d) => d.outcome),
          "duplicate",
        );
      }),
    { workers: new Map() },
  ),
);

it.effect("coalesces 3 deliveries into one run with the latest body, headers and query", () => {
  const count = 3;
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, launches }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            prompt: "{{body.value}} {{headers.version}} {{query.version}}",
            schedule: {
              type: "webhook",
              dedupe: { coalesceKey: "{{body.key}}", coalesceWindowSeconds: 10 },
            },
          }),
        );
        for (let value = 1; value <= count; value++) {
          const bodyText = JSON.stringify({ key: "B", value });
          yield* service.triggerWebhook(
            requestFor(task, {
              bodyText,
              body: new TextEncoder().encode(bodyText),
              headers: { version: String(value) },
              query: `version=${value}`,
            }),
          );
          if (value < count) yield* TestClock.adjust("2 seconds");
        }
        const owner = (yield* service.listWebhookDeliveries({
          id: task.id,
          acceptAnyOutcome: true,
        })).deliveries.find((delivery) => delivery.outcome === "accepted")!;
        assert.isTrue(owner.pendingWindow);
        const beforeDispatch = (yield* service.getWebhookDelivery({
          id: task.id,
          deliveryId: owner.id,
          acceptAnyOutcome: true,
        })).delivery;
        assert.isTrue(beforeDispatch.pendingWindow);
        assert.equal(beforeDispatch.body, JSON.stringify({ key: "B", value: count }));
        assert.equal(beforeDispatch.headers.version, String(count));
        assert.equal(beforeDispatch.query, `version=${count}`);
        assert.equal(
          beforeDispatch.bodyBytes,
          new TextEncoder().encode(beforeDispatch.body).byteLength,
        );
        assert.equal(yield* Queue.size(launches), 0);
        yield* workers.get("webhook-coalescing")!;
        assert.equal(yield* Queue.size(launches), 0);
        yield* TestClock.adjust("6 seconds");
        yield* workers.get("webhook-coalescing")!;
        const launched = yield* Queue.take(launches);
        assert.equal(
          (launched.initialMessage!.text.match(new RegExp(`>${count}<`, "g")) ?? []).length,
          3,
        );
        yield* workers.get("webhook-coalescing")!;
        assert.equal(yield* Queue.size(launches), 0);
        const outcomes = (yield* service.listWebhookDeliveries({
          id: task.id,
          acceptAnyOutcome: true,
        })).deliveries.map((d) => d.outcome);
        const afterDispatch = (yield* service.getWebhookDelivery({
          id: task.id,
          deliveryId: owner.id,
          acceptAnyOutcome: true,
        })).delivery;
        assert.isFalse(afterDispatch.pendingWindow);
        assert.equal(afterDispatch.body, beforeDispatch.body);
        assert.include(afterDispatch.renderedPrompt!, `>${count}<`);
        assert.equal(outcomes.filter((o) => o === "accepted").length, 1);
        assert.equal(outcomes.filter((o) => o === "coalesced").length, count - 1);
      }),
    { workers },
  );
});

it.effect("a coalesced window dispatches the prompt saved after it opened", () => {
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, launches }) =>
      Effect.gen(function* () {
        const schedule = {
          type: "webhook",
          dedupe: { coalesceKey: "{{body.id}}", coalesceWindowSeconds: 10 },
        };
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({ prompt: "Use the original instructions.", schedule }),
        );
        const bodyText = JSON.stringify({ id: "review" });
        yield* service.triggerWebhook(
          requestFor(task, { bodyText, body: new TextEncoder().encode(bodyText) }),
        );
        yield* service.upsert(
          yield* webhookTaskInput({ prompt: "Use the updated instructions.", schedule }),
        );
        yield* TestClock.adjust("10 seconds");
        yield* workers.get("webhook-coalescing")!;
        const launched = yield* Queue.take(launches);
        assert.equal(launched.initialMessage?.text, "Use the updated instructions.");
        const owner = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries[0]!;
        const { delivery } = yield* service.getWebhookDelivery({
          id: task.id,
          deliveryId: owner.id,
        });
        assert.equal(delivery.renderedPrompt, "Use the updated instructions.");
      }),
    { workers },
  );
});

it.effect("retrying a running window keeps the prompt it was dispatched with", () => {
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, sql, launches }) =>
      Effect.gen(function* () {
        const schedule = {
          type: "webhook",
          dedupe: { coalesceKey: "{{body}}", coalesceWindowSeconds: 10 },
        };
        const save = (prompt: string) =>
          Effect.flatMap(webhookTaskInput({ prompt, schedule }), service.upsert);
        const { task } = yield* save("Prompt when the window opened");
        yield* service.triggerWebhook(requestFor(task));
        yield* save("Prompt at dispatch");
        yield* sql`CREATE TRIGGER fail_completion BEFORE UPDATE ON scheduled_tasks
          WHEN NEW.last_run_status = 'succeeded' BEGIN SELECT RAISE(FAIL, 'completion unavailable'); END`;
        yield* TestClock.adjust("10 seconds");
        yield* drainPendingDispatch(workers);
        const launched = yield* Queue.take(launches);
        assert.equal(launched.initialMessage?.text, "Prompt at dispatch");
        yield* save("Prompt saved after dispatch");
        yield* sql`DROP TRIGGER fail_completion`;
        yield* drainPendingDispatch(workers);
        assert.equal((yield* sql`SELECT 1 FROM scheduled_task_webhook_pending`).length, 0);
        const owner = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries[0]!;
        const { delivery } = yield* service.getWebhookDelivery({
          id: task.id,
          deliveryId: owner.id,
        });
        assert.equal(delivery.renderedPrompt, "Prompt at dispatch");
      }),
    { workers },
  );
});

it.effect.each([false, true])(
  "records one run when a coalesced webhook fails to dispatch (completion failure: %s)",
  (failCompletion) => {
    const workers = new Map<string, Effect.Effect<void>>();
    return withService(
      ({ service, sql }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* webhookTaskInput({
              schedule: {
                type: "webhook",
                dedupe: { coalesceKey: "{{body}}", coalesceWindowSeconds: 10 },
              },
            }),
          );
          const accepted = yield* service.triggerWebhook(requestFor(task));
          if (accepted._tag !== "accepted") {
            throw new Error(`Expected the webhook to be accepted, got ${accepted._tag}`);
          }
          if (failCompletion) {
            yield* sql`CREATE TRIGGER fail_completion BEFORE UPDATE ON scheduled_tasks
              WHEN OLD.last_run_status = 'running' AND NEW.last_run_status = 'failed'
                AND NEW.run_count = OLD.run_count + 1
              BEGIN SELECT RAISE(FAIL, 'completion unavailable'); END`;
          }
          yield* TestClock.adjust("10 seconds");
          yield* drainPendingDispatch(workers);

          const [stored] = (yield* service.list()).tasks;
          assert.equal(stored?.lastRunStatus, "failed");
          assert.equal(stored?.runCount, 1);
          assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_pending`, 0);
          const { runs } = yield* service.listRuns({ id: task.id });
          assert.lengthOf(runs, 1);
          assert.include(runs[0]!, {
            fireKey: `${task.id}:webhook:${accepted.deliveryId}`,
            status: "failed",
            trigger: "webhook",
          });
          assert.equal(runs[0]?.startedAt, stored?.lastRunAt);
        }),
      { workers, failLaunches: { remaining: 1 } },
    );
  },
);

it.effect("a coalesced window fails its delivery when the task row cannot be read", () => {
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, sql, launches }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            schedule: {
              type: "webhook",
              dedupe: { coalesceKey: "{{body}}", coalesceWindowSeconds: 10 },
            },
          }),
        );
        yield* service.triggerWebhook(requestFor(task));
        yield* sql`UPDATE scheduled_tasks SET model_selection_json = 'not json' WHERE task_id = ${task.id}`;
        yield* TestClock.adjust("10 seconds");
        yield* drainPendingDispatch(workers);
        assert.equal(yield* Queue.size(launches), 0);
        assert.equal((yield* sql`SELECT 1 FROM scheduled_task_webhook_pending`).length, 0);
        const [delivery] = yield* sql<{
          outcome: string;
          error: string | null;
        }>`SELECT outcome, error FROM scheduled_task_webhook_deliveries`;
        assert.equal(delivery?.outcome, "dispatch_failed");
        // Failing before dispatch means a later successful read cannot send the stale snapshot.
        assert.equal(delivery?.error, "The pending webhook payload could not be prepared.");
      }),
    { workers },
  );
});

it.effect("recovers a persisted coalescing window after restarting the service", () => {
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, sql }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            schedule: {
              type: "webhook",
              dedupe: { coalesceKey: "{{headers.content-type}}", coalesceWindowSeconds: 10 },
            },
          }),
        );
        yield* service.triggerWebhook(requestFor(task));
        yield* TestClock.adjust("4 seconds");
        const restartedWorkers = new Map<string, Effect.Effect<void>>();
        yield* withService(
          ({ launches }) =>
            Effect.gen(function* () {
              yield* restartedWorkers.get("webhook-coalescing")!;
              assert.equal(yield* Queue.size(launches), 0);
              yield* TestClock.adjust("6 seconds");
              yield* restartedWorkers.get("webhook-coalescing")!;
              yield* Queue.take(launches);
              yield* restartedWorkers.get("webhook-coalescing")!;
              assert.equal(yield* Queue.size(launches), 0);
              assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_pending`).length, 0);
            }),
          { sql, workers: restartedWorkers },
        );
      }),
    { workers },
  );
});

it.effect("queue-full deliveries release replay keys so a later retry runs", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    yield* withService(
      ({ service, launches }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* webhookTaskInput({
              schedule: { type: "webhook", dedupe: { replayKey: "{{headers.delivery-id}}" } },
            }),
          );
          const request = (i: number) =>
            requestFor(task, { headers: { "delivery-id": String(i) } });
          for (let i = 0; i < 20; i++) yield* service.triggerWebhook(request(i));
          yield* Queue.take(launches);
          const full = yield* service.triggerWebhook(request(20));
          assert.equal(full._tag === "rate_limited" && full.outcome, "queue_full");
          yield* Deferred.succeed(gate, undefined);
          for (let i = 1; i < 20; i++) yield* Queue.take(launches);
          const retry = yield* service.triggerWebhook(request(20));
          assert.equal(retry._tag === "accepted" && retry.outcome, "accepted");
          yield* Queue.take(launches);
        }),
      { gate },
    );
  }),
);

it.effect("guards bad-signature floods separately from valid run admission", () =>
  withService(({ service, sql }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: { header: "signature", encoding: "hex", prefix: "", secret: "secret" },
          },
        }),
      );
      const results = yield* Effect.forEach(Array.from({ length: 75 }), () =>
        service.triggerWebhook(requestFor(task)),
      );
      assert.equal(results.filter((result) => result._tag === "rejected_signature").length, 60);
      assert.equal(results.filter((result) => result._tag === "rate_limited").length, 15);
      assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_deliveries`).length, 51);
    }),
  ),
);

it.effect("start failures release both replay keys and relay claims for redelivery", () =>
  withService(
    ({ service, sql, launches }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            schedule: { type: "webhook", dedupe: { replayKey: "{{body}}" } },
          }),
        );
        const request = requestFor(task, { relayDeliveryId: "failed-start" });
        yield* waitForSpan(
          service.triggerWebhook(request),
          "ScheduledTaskService.runWebhookDelivery",
        );
        yield* Queue.take(launches);
        assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_replay_keys`).length, 0);
        assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`).length, 0);
        assert.equal((yield* service.list()).tasks[0]!.lastRunError, "injected start failure");
        const retry = yield* waitForSpan(
          service.triggerWebhook(request),
          "ScheduledTaskService.runWebhookDelivery",
        );
        assert.equal(retry._tag === "accepted" && retry.outcome, "accepted");
        yield* Queue.take(launches);
        assert.equal((yield* service.list()).tasks[0]!.lastRunStatus, "succeeded");
      }),
    { failLaunches: { remaining: 1 } },
  ),
);

it.effect.each(["immediate", "coalesced"] as const)(
  "marks a strict resolver error as a failed %s delivery and releases replay and relay claims for redelivery",
  (mode) =>
    Effect.gen(function* () {
      const startMillis = Date.parse("2026-07-03T13:00:00.000Z");
      yield* TestClock.setTime(startMillis);
      const workers = new Map<string, Effect.Effect<void>>();
      yield* withService(
        ({ service, sql, launches }) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(
              yield* webhookTaskInput({
                modelRoute: { role: "report", strict: true },
                schedule: {
                  type: "webhook",
                  dedupe: {
                    replayKey: "{{body}}",
                    ...(mode === "coalesced"
                      ? { coalesceKey: "{{body}}", coalesceWindowSeconds: 10 }
                      : {}),
                  },
                },
              }),
            );
            const delivery = requestFor(task, { relayDeliveryId: `strict-err-${mode}-1` });
            if (mode === "immediate") {
              const first = yield* waitForSpan(
                service.triggerWebhook(delivery),
                "ScheduledTaskService.runWebhookDelivery",
              );
              assert.equal(first._tag === "accepted" && first.outcome, "accepted");
            } else {
              const first = yield* service.triggerWebhook(delivery);
              assert.equal(first._tag === "accepted" && first.outcome, "accepted");
              yield* TestClock.setTime(startMillis + 10_000);
              yield* drainPendingDispatch(workers);
            }

            assert.equal(yield* Queue.size(launches), 0);
            assert.deepEqual(yield* sql`SELECT * FROM orchestration_command_receipts`, []);
            const { runs } = yield* service.listRuns({ id: task.id });
            assert.lengthOf(runs, 1);
            assert.include(runs[0]!, {
              fireKey: `${task.id}:webhook:delivery:relay:strict-err-${mode}-1`,
              status: "failed",
              modelRouteError: "resolver_unconfigured",
              modelRouteFallback: false,
              resolvedModelSelection: null,
              threadId: null,
            });

            // Strict resolver errors take the failed-delivery path and release both claims.
            const deliveries = (yield* service.listWebhookDeliveries({
              id: task.id,
              acceptAnyOutcome: true,
            })).deliveries;
            assert.equal(deliveries[0]?.outcome, "dispatch_failed");
            assert.equal(deliveries[0]?.pendingWindow, false);
            assert.deepEqual(yield* sql`SELECT * FROM scheduled_task_webhook_replay_keys`, []);
            assert.deepEqual(yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`, []);
            assert.deepEqual(yield* sql`SELECT * FROM scheduled_task_webhook_pending`, []);

            // Redelivery with the same relayDeliveryId is accepted (not deduplicated) and retries.
            const redelivery =
              mode === "immediate"
                ? yield* waitForSpan(
                    service.triggerWebhook(delivery),
                    "ScheduledTaskService.runWebhookDelivery",
                  )
                : yield* service.triggerWebhook(delivery);
            assert.equal(redelivery._tag === "accepted" && redelivery.outcome, "accepted");
            if (mode === "coalesced") {
              yield* TestClock.setTime(startMillis + 20_000);
              yield* drainPendingDispatch(workers);
            }
            assert.lengthOf((yield* service.listRuns({ id: task.id })).runs, 2);
          }),
        { workers },
      );
    }),
);

it.effect("main retention keeps fifty runs and preserves filtered and dedupe buckets", () =>
  withService(({ service, sql, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      yield* service.triggerWebhook(requestFor(task));
      yield* Queue.take(launches);
      for (const outcome of ["filtered", "duplicate"]) {
        yield* sql`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 20)
        INSERT INTO scheduled_task_webhook_deliveries
        SELECT ${outcome} || n.value, d.task_id, d.received_at, d.method, d.query, d.headers_json, d.body,
          d.body_bytes, d.body_truncated, ${outcome}, d.signature_verified, d.missing_fields_json, d.rendered_prompt, d.error
        FROM n CROSS JOIN (SELECT * FROM scheduled_task_webhook_deliveries WHERE outcome = 'accepted' LIMIT 1) d`;
      }
      for (let i = 0; i < 59; i++) {
        assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "accepted");
        yield* Queue.take(launches);
      }
      const counts = yield* sql<{
        outcome: string;
        count: number;
      }>`SELECT outcome, COUNT(*) AS count FROM scheduled_task_webhook_deliveries GROUP BY outcome ORDER BY outcome`;
      assert.deepEqual(counts, [
        { outcome: "accepted", count: 50 },
        { outcome: "duplicate", count: 20 },
        { outcome: "filtered", count: 20 },
      ]);
    }),
  ),
);

it.effect("checks filters after the signature and max age, and runs only matching deliveries", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: {
              header: "x-hub-signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret: "s3cret",
            },
            maxDeliveryAgeMinutes: 30,
            filters: [
              { path: "headers.x-github-event", op: "equals", value: "pull_request" },
              { path: "body.action", op: "in", value: ["opened", "reopened"] },
            ],
          },
        }),
      );
      const delivery = (
        event: string,
        action: string,
        options: { readonly signed?: boolean; readonly receivedAt?: string } = {},
      ) => {
        const body = new TextEncoder().encode(
          JSON.stringify({ action, pull_request: { url: "https://github.com/org/repo/pull/45" } }),
        );
        const signature = `sha256=${NodeCrypto.createHmac("sha256", "s3cret").update(body).digest("hex")}`;
        return requestFor(task, {
          headers: {
            "content-type": "application/json",
            "x-github-event": event,
            ...(options.signed === false ? {} : { "x-hub-signature-256": signature }),
          },
          body,
          bodyText: new TextDecoder().decode(body),
          ...(options.receivedAt === undefined
            ? {}
            : { relayDeliveryId: "old", receivedAt: options.receivedAt }),
        });
      };
      const now = yield* DateTime.now;
      const old = DateTime.formatIso(DateTime.subtract(now, { minutes: 31 }));

      // A request failing a filter is still refused first for its signature or age.
      const unsigned = yield* service.triggerWebhook(delivery("push", "opened", { signed: false }));
      assert.equal(unsigned._tag, "rejected_signature");
      const tooOld = yield* service.triggerWebhook(delivery("push", "opened", { receivedAt: old }));
      assert.equal(tooOld._tag, "expired");

      const wrongEvent = yield* service.triggerWebhook(delivery("push", "opened"));
      const wrongAction = yield* service.triggerWebhook(delivery("pull_request", "closed"));
      assert.deepInclude(wrongEvent, { _tag: "accepted", outcome: "filtered" });
      assert.deepInclude(wrongAction, { _tag: "accepted", outcome: "filtered" });
      assert.equal(yield* Queue.size(launches), 0);
      const [listed] = (yield* service.list()).tasks;
      assert.equal(listed?.runCount, 0);
      assert.equal(listed?.lastRunStatus, "never");

      const matched = yield* service.triggerWebhook(delivery("pull_request", "opened"));
      assert.deepInclude(matched, { _tag: "accepted", outcome: "accepted" });
      assert.include((yield* Queue.take(launches)).initialMessage?.text ?? "", "pull/45");

      const deliveries = (yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      })).deliveries;
      const filtered = deliveries
        .filter((entry) => entry.outcome === "filtered")
        .map((entry) => [entry.signatureVerified, entry.error]);
      assert.sameDeepMembers(filtered, [
        [true, "Filter 1 (headers.x-github-event) did not match."],
        [true, "Filter 2 (body.action) did not match."],
      ]);
    }),
  ),
);

it.effect.each(["immediate", "coalesced"] as const)(
  "keeps a coordinator-held %s webhook pending and dispatches it exactly once on retry under the same replay key",
  (mode) =>
    Effect.gen(function* () {
      const startMillis = Date.parse("2026-07-03T12:00:00.000Z");
      yield* TestClock.setTime(startMillis);
      const workers = new Map<string, Effect.Effect<void>>();
      let holdActive = true;
      const stderr = [
        "synthetic resolver diagnostic",
        'Authorization: "synthetic-auth-first',
        'synthetic-auth-continuation"',
        'Cookie: "synthetic-cookie-first',
        'synthetic-cookie-continuation"',
        'password="synthetic-password"',
      ].join("\n");
      const resolvedModel = "gpt-6.1-terra";
      const codexProvider: ServerProvider = {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-01T00:00:00.000Z",
        models: [
          {
            slug: resolvedModel,
            name: "GPT 6.1 Terra",
            aliases: [],
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          },
        ],
        slashCommands: [],
        skills: [],
      };
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") {
            return Effect.die("Expected StandardCommand");
          }
          const taskArg = command.args[command.args.indexOf("--scheduled-task") + 1];
          const runArg = command.args[command.args.indexOf("--run") + 1];
          const roleArg = command.args[command.args.indexOf("--role") + 1];
          const payload = holdActive
            ? {
                action: "hold",
                allow: false,
                ok: false,
                reason: "coordinator_busy",
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
              }
            : {
                action: "run",
                allow: true,
                ok: true,
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
                target: {
                  providerInstanceId: "codex",
                  model: resolvedModel,
                },
              };
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(88),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.succeed(new TextEncoder().encode(stderr)),
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );

      yield* withService(
        ({ service, launches, sql }) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(
              yield* webhookTaskInput({
                modelRoute: { role: "orchestrator", strict: true },
                schedule: {
                  type: "webhook",
                  dedupe: {
                    replayKey: "{{body.pull_request.url}}",
                    ...(mode === "coalesced"
                      ? { coalesceKey: "{{body.pull_request.url}}", coalesceWindowSeconds: 10 }
                      : {}),
                  },
                },
              }),
            );
            const delivery = requestFor(task, { relayDeliveryId: `held-${mode}-1` });
            if (mode === "immediate") {
              const first = yield* waitForSpan(
                service.triggerWebhook(delivery),
                "ScheduledTaskService.runWebhookDelivery",
              );
              assert.deepInclude(first, { _tag: "accepted", outcome: "accepted" });
            } else {
              const first = yield* service.triggerWebhook(delivery);
              assert.deepInclude(first, { _tag: "accepted", outcome: "accepted" });
              yield* TestClock.setTime(startMillis + 10_000);
              yield* drainPendingDispatch(workers);
            }

            // Held: not dispatched, no runCount bump, delivery stays pending with replay key claimed.
            assert.equal(yield* Queue.size(launches), 0);
            const heldTask = yield* service.find(task.id);
            assert.equal(heldTask?.lastRunStatus, "held");
            assert.equal(heldTask?.runCount, 0);
            assert.equal(heldTask?.lastRunError, null);
            assert.equal(heldTask?.modelRouteError, "coordinator_hold");

            const pendingWhileHeld = yield* sql<{
              state: string;
              due_at: number;
              request_json: string;
            }>`
              SELECT state, due_at, request_json FROM scheduled_task_webhook_pending WHERE task_id = ${task.id}
            `;
            assert.lengthOf(pendingWhileHeld, 1);
            assert.equal(pendingWhileHeld[0]?.state, "held");
            const heldDueAt = pendingWhileHeld[0]!.due_at;
            const holdBase = mode === "coalesced" ? startMillis + 10_000 : startMillis;
            assert.equal(heldDueAt, holdBase + 5 * 60_000);

            const [taskRow] = yield* sql<{ last_run_model_route_json: string }>`
              SELECT * FROM scheduled_tasks WHERE task_id = ${task.id}
            `;
            const persisted = JSON.stringify([taskRow, pendingWhileHeld[0]?.request_json]);
            for (const text of [
              "synthetic-auth-continuation",
              "synthetic-cookie-continuation",
              "synthetic-password",
              "synthetic resolver diagnostic",
            ]) {
              assert.isFalse(persisted.includes(text), `Persisted resolver output: ${text}`);
            }
            const stored = JSON.parse(taskRow!.last_run_model_route_json);
            assert.notProperty(stored._hold, "stderr");
            assert.equal(stored._hold.reason, "coordinator_hold");

            const { reason: _reason, ...legacyHold } = stored._hold;
            const legacy = decodeHeldRoute(
              JSON.stringify({
                ...stored,
                _hold: { ...legacyHold, code: "coordinator_busy", detail: null, stderr },
              }),
            );
            assert.deepEqual(Option.getOrThrow(legacy)._hold, legacyHold);

            const deliveriesWhileHeld = (yield* service.listWebhookDeliveries({
              id: task.id,
              acceptAnyOutcome: true,
            })).deliveries;
            assert.equal(deliveriesWhileHeld[0]?.outcome, "accepted");
            assert.equal(deliveriesWhileHeld[0]?.pendingWindow, true);
            assert.equal(deliveriesWhileHeld[0]?.held, true);
            const detailWhileHeld = (yield* service.getWebhookDelivery({
              id: task.id,
              deliveryId: deliveriesWhileHeld[0]!.id,
              acceptAnyOutcome: true,
            })).delivery;
            assert.equal(detailWhileHeld.held, true);

            // Re-delivery with the same replay key while held is deduplicated, never re-queued.
            const dupWhileHeld = yield* service.triggerWebhook(
              requestFor(task, { relayDeliveryId: `held-${mode}-dup` }),
            );
            assert.deepInclude(dupWhileHeld, { _tag: "accepted", outcome: "duplicate" });

            // Before backoff elapses, worker tick does not dispatch.
            yield* TestClock.setTime(holdBase + 2 * 60_000);
            yield* workers.get("webhook-coalescing")!;
            assert.equal(yield* Queue.size(launches), 0);

            // Hold clears; retry at due_at dispatches EXACTLY ONCE under the original delivery/command ID.
            holdActive = false;
            yield* TestClock.setTime(heldDueAt);
            yield* drainPendingDispatch(workers);

            const dispatched = yield* Queue.take(launches);
            assert.equal(
              dispatched.commandId,
              `scheduled-task:${task.id}:webhook:delivery:relay:held-${mode}-1`,
            );
            assert.deepEqual(dispatched.initialMessage?.modelSelection, {
              instanceId: ProviderInstanceId.make("codex"),
              model: resolvedModel,
            });
            assert.equal(yield* Queue.size(launches), 0);

            const afterClear = yield* service.find(task.id);
            assert.equal(afterClear?.lastRunStatus, "succeeded");
            assert.equal(afterClear?.runCount, 1);
            assert.equal(afterClear?.modelRouteError, null);
            assert.deepEqual(
              yield* sql`SELECT * FROM scheduled_task_webhook_pending WHERE task_id = ${task.id}`,
              [],
            );
            const deliveriesAfterClear = (yield* service.listWebhookDeliveries({
              id: task.id,
              acceptAnyOutcome: true,
            })).deliveries;
            assert.equal(deliveriesAfterClear[0]?.held, false);

            // Replay key remains claimed after dispatch, and extra worker ticks do not re-dispatch.
            const dupAfterClear = yield* service.triggerWebhook(
              requestFor(task, { relayDeliveryId: `held-${mode}-dup-after` }),
            );
            assert.deepInclude(dupAfterClear, { _tag: "accepted", outcome: "duplicate" });
            yield* workers.get("webhook-coalescing")!;
            assert.equal(yield* Queue.size(launches), 0);
          }),
        {
          workers,
          settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
          providers: [codexProvider],
          spawner,
        },
      );
    }),
);

it.effect(
  "tracks hold retry backoff attempts per webhook delivery independently across deliveries and intervening successes",
  () =>
    Effect.gen(function* () {
      const startMillis = Date.parse("2026-07-03T14:00:00.000Z");
      yield* TestClock.setTime(startMillis);
      const workers = new Map<string, Effect.Effect<void>>();
      let holdActive = true;
      const resolvedModel = "gpt-6.1-terra";
      const codexProvider: ServerProvider = {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-01T00:00:00.000Z",
        models: [
          {
            slug: resolvedModel,
            name: "GPT 6.1 Terra",
            aliases: [],
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          },
        ],
        slashCommands: [],
        skills: [],
      };
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") {
            return Effect.die("Expected StandardCommand");
          }
          const taskArg = command.args[command.args.indexOf("--scheduled-task") + 1];
          const runArg = command.args[command.args.indexOf("--run") + 1];
          const roleArg = command.args[command.args.indexOf("--role") + 1];
          const payload = holdActive
            ? {
                action: "hold",
                allow: false,
                ok: false,
                reason: "coordinator_busy",
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
              }
            : {
                action: "run",
                allow: true,
                ok: true,
                scheduled_task: taskArg,
                run: runArg,
                role: roleArg,
                target: {
                  providerInstanceId: "codex",
                  model: resolvedModel,
                },
              };
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(89),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );

      const bodyFor = (id: string) => {
        const text = JSON.stringify({
          id,
          pull_request: { url: `https://github.com/org/repo/pull/${id}` },
        });
        return { body: new TextEncoder().encode(text), bodyText: text };
      };

      yield* withService(
        ({ service, launches, sql }) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(
              yield* webhookTaskInput({
                modelRoute: { role: "orchestrator", strict: true },
                schedule: {
                  type: "webhook",
                  dedupe: { replayKey: "{{body.id}}" },
                },
              }),
            );

            // T0: Delivery A held -> 5m backoff (attempt 1).
            yield* waitForSpan(
              service.triggerWebhook(
                requestFor(task, { ...bodyFor("A"), relayDeliveryId: "per-delivery-A" }),
              ),
              "ScheduledTaskService.runWebhookDelivery",
            );
            // T0 + 1m: Delivery B held -> MUST also get 5m backoff (attempt 1), not 10m from A.
            yield* TestClock.setTime(startMillis + 60_000);
            yield* waitForSpan(
              service.triggerWebhook(
                requestFor(task, { ...bodyFor("B"), relayDeliveryId: "per-delivery-B" }),
              ),
              "ScheduledTaskService.runWebhookDelivery",
            );

            const afterAB = yield* sql<{ delivery_id: string; due_at: number; state: string }>`
              SELECT delivery_id, due_at, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} ORDER BY delivery_id
            `;
            assert.deepEqual(afterAB, [
              {
                delivery_id: "delivery:relay:per-delivery-A",
                due_at: startMillis + 5 * 60_000,
                state: "held",
              },
              {
                delivery_id: "delivery:relay:per-delivery-B",
                due_at: startMillis + 60_000 + 5 * 60_000,
                state: "held",
              },
            ]);

            // T0 + 2m: Delivery C succeeds in between -> overwrites task last_run_status to succeeded.
            holdActive = false;
            yield* TestClock.setTime(startMillis + 2 * 60_000);
            yield* waitForSpan(
              service.triggerWebhook(
                requestFor(task, { ...bodyFor("C"), relayDeliveryId: "per-delivery-C" }),
              ),
              "ScheduledTaskService.runWebhookDelivery",
            );
            yield* Queue.take(launches);
            assert.equal((yield* service.find(task.id))?.lastRunStatus, "succeeded");

            // T0 + 5m: Hold returns; Delivery A retries -> MUST get 10m backoff (attempt 2), not reset to 5m.
            holdActive = true;
            yield* TestClock.setTime(startMillis + 5 * 60_000);
            yield* drainPendingDispatch(workers);
            const [rowAAfterRetry] = yield* sql<{ due_at: number; state: string }>`
              SELECT due_at, state FROM scheduled_task_webhook_pending
              WHERE delivery_id = 'delivery:relay:per-delivery-A'
            `;
            assert.deepEqual(rowAAfterRetry, {
              due_at: startMillis + 5 * 60_000 + 10 * 60_000,
              state: "held",
            });

            // T0 + 6m: Delivery B retries -> MUST also get 10m backoff (attempt 2).
            yield* TestClock.setTime(startMillis + 6 * 60_000);
            yield* drainPendingDispatch(workers);
            const [rowBAfterRetry] = yield* sql<{ due_at: number; state: string }>`
              SELECT due_at, state FROM scheduled_task_webhook_pending
              WHERE delivery_id = 'delivery:relay:per-delivery-B'
            `;
            assert.deepEqual(rowBAfterRetry, {
              due_at: startMillis + 6 * 60_000 + 10 * 60_000,
              state: "held",
            });

            // Hold clears: A and B both dispatch once at their respective retry deadlines.
            holdActive = false;
            yield* TestClock.setTime(startMillis + 16 * 60_000);
            yield* drainPendingDispatch(workers);
            const dispatchedA = yield* Queue.take(launches);
            const dispatchedB = yield* Queue.take(launches);
            assert.sameMembers(
              [dispatchedA.commandId, dispatchedB.commandId],
              [
                `scheduled-task:${task.id}:webhook:delivery:relay:per-delivery-A`,
                `scheduled-task:${task.id}:webhook:delivery:relay:per-delivery-B`,
              ],
            );
            assert.deepEqual(yield* sql`SELECT * FROM scheduled_task_webhook_pending`, []);
            assert.equal((yield* service.find(task.id))?.runCount, 3);
          }),
        {
          workers,
          settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
          providers: [codexProvider],
          spawner,
        },
      );
    }),
);

it.effect(
  "does not let a stale webhook Hold clear nextRunAt when an edit converts the task to a timer between initial snapshot and CAS",
  () =>
    Effect.gen(function* () {
      const startMillis = Date.parse("2026-07-03T15:00:00.000Z");
      yield* TestClock.setTime(startMillis);
      const workers = new Map<string, Effect.Effect<void>>();
      const originReadStarted = yield* Deferred.make<void>();
      const originReadRelease = yield* Deferred.make<void>();
      let interceptOriginRead = false;
      const codexProvider: ServerProvider = {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-01T00:00:00.000Z",
        models: [
          {
            slug: "gpt-6.1-terra",
            name: "GPT 6.1 Terra",
            aliases: [],
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          },
        ],
        slashCommands: [],
        skills: [],
      };
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") {
            return Effect.die("Expected StandardCommand");
          }
          const taskArg = command.args[command.args.indexOf("--scheduled-task") + 1];
          const runArg = command.args[command.args.indexOf("--run") + 1];
          const roleArg = command.args[command.args.indexOf("--role") + 1];
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(90),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.die("unused"),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.die("unused"),
              stdin: null as never,
              stdout: Stream.succeed(
                new TextEncoder().encode(
                  JSON.stringify({
                    action: "hold",
                    allow: false,
                    ok: false,
                    reason: "coordinator_busy",
                    scheduled_task: taskArg,
                    run: runArg,
                    role: roleArg,
                  }),
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => null as never,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );

      yield* withService(
        ({ service, launches, sql }) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(
              yield* webhookTaskInput({
                modelRoute: { role: "orchestrator", strict: true },
                schedule: {
                  type: "webhook",
                  dedupe: { replayKey: "{{body.pull_request.url}}" },
                },
              }),
            );

            // Pause runTask inside its initial findTask snapshot read, before the CAS baseline read.
            interceptOriginRead = true;
            const deliveryDone = yield* Deferred.make<void>();
            const tracer = Tracer.make({
              span: (options) => {
                const span = new Tracer.NativeSpan(options);
                const end = span.end.bind(span);
                span.end = (...args) => {
                  end(...args);
                  if (span.name === "ScheduledTaskService.runWebhookDelivery") {
                    Deferred.doneUnsafe(deliveryDone, Effect.void);
                  }
                };
                return span;
              },
            });
            const accepted = yield* service
              .triggerWebhook(requestFor(task, { relayDeliveryId: "b1-webhook-to-timer" }))
              .pipe(Effect.withTracer(tracer));
            assert.deepInclude(accepted, { _tag: "accepted", outcome: "accepted" });

            yield* Deferred.await(originReadStarted);

            // Convert the task from webhook to a 60s interval timer while runTask holds the initial webhook snapshot.
            const edited = yield* service.upsert(
              yield* webhookTaskInput({
                id: task.id,
                modelRoute: { role: "orchestrator", strict: true },
                schedule: { type: "interval", everyMs: 60_000 },
              }),
            );
            const expectedTimerNextRunAt = DateTime.formatIso(
              DateTime.makeUnsafe(startMillis + 60_000),
            );
            assert.equal(edited.task.schedule.type, "interval");
            assert.equal(edited.task.nextRunAt, expectedTimerNextRunAt);

            yield* Deferred.succeed(originReadRelease, undefined);
            yield* Deferred.await(deliveryDone);

            const after = yield* service.find(task.id);
            assert.equal(after?.schedule.type, "interval");
            assert.equal(after?.nextRunAt, expectedTimerNextRunAt);
            assert.notEqual(after?.lastRunStatus, "held");
            assert.notEqual(after?.lastRunStatus, "running");
            assert.equal(yield* Queue.size(launches), 0);
            assert.deepEqual(
              yield* sql`SELECT * FROM scheduled_task_webhook_pending WHERE task_id = ${task.id}`,
              [],
            );
          }),
        {
          workers,
          onWebhookOriginRead: Effect.suspend(() => {
            if (!interceptOriginRead) return Effect.void;
            interceptOriginRead = false;
            return Deferred.succeed(originReadStarted, undefined).pipe(
              Effect.andThen(Deferred.await(originReadRelease)),
            );
          }),
          settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
          providers: [codexProvider],
          spawner,
        },
      );
    }),
);

const routedModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-terra" };

const routedService = {
  settings: { scheduledTaskModelRouteCommand: ["/usr/local/bin/router"] },
  providers: [
    {
      driver: ProviderDriverKind.make("codex"),
      instanceId: routedModel.instanceId,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z",
      models: [
        {
          slug: routedModel.model,
          name: "GPT 6.1 Terra",
          aliases: [],
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
      ],
      slashCommands: [],
      skills: [],
    },
  ] satisfies ReadonlyArray<ServerProvider>,
  spawner: Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand") return Effect.die("Expected StandardCommand");
      const arg = (name: string) => command.args[command.args.indexOf(name) + 1];
      const payload = {
        action: "run",
        allow: true,
        ok: true,
        scheduled_task: arg("--scheduled-task"),
        run: arg("--run"),
        role: arg("--role"),
        target: { providerInstanceId: routedModel.instanceId, model: routedModel.model },
      };
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(91),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.die("unused"),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.die("unused"),
          stdin: null as never,
          stdout: Stream.succeed(new TextEncoder().encode(JSON.stringify(payload))),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => null as never,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  ),
};

const coalescedTaskInput = (modelRoute: unknown) =>
  webhookTaskInput({
    ...(modelRoute === undefined ? {} : { modelRoute }),
    schedule: {
      type: "webhook",
      dedupe: {
        replayKey: "{{body}}",
        coalesceKey: "{{body}}",
        coalesceWindowSeconds: 10,
      },
    },
  });

const acceptLaunch = (sql: SqlClient.SqlClient, input: LaunchInput) =>
  sql`
    INSERT INTO orchestration_command_receipts
      (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
    VALUES (${input.commandId}, 'thread', 'thread-1', 'thread.create',
      '2026-12-01T00:00:00.000Z', 1, 'accepted', NULL)
  `.pipe(Effect.orDie, Effect.asVoid);

/** Stops the service while a coalesced delivery's dispatch is still waiting for its reply. */
const shutDownDuringDispatch = (
  sql: SqlClient.SqlClient,
  modelRoute: unknown,
  options: Pick<
    NonNullable<Parameters<typeof withService>[1]>,
    "settings" | "providers" | "spawner"
  >,
  whileSuspended: (
    service: ScheduledTaskService.ScheduledTaskService["Service"],
    launch: LaunchInput,
  ) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const workers = new Map<string, Effect.Effect<void>>();
    const gate = yield* Deferred.make<void>();
    return yield* withService(
      ({ service, launches }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(yield* coalescedTaskInput(modelRoute));
          yield* service.triggerWebhook(requestFor(task, { relayDeliveryId: "suspended" }));
          yield* TestClock.adjust("10 seconds");
          yield* workers.get("webhook-coalescing")!;
          const launch = yield* Queue.take(launches);
          yield* whileSuspended(service, launch);
          return { task, launch };
        }),
      { ...options, sql, workers, gate },
    );
  });

it.effect("a strict webhook interrupted by shutdown is delivered exactly once after restart", () =>
  withService(({ sql }) =>
    Effect.gen(function* () {
      const { task, launch } = yield* shutDownDuringDispatch(
        sql,
        { role: "report", strict: true },
        routedService,
        () => Effect.void,
      );
      assert.deepEqual(yield* sql`SELECT state FROM scheduled_task_webhook_pending`, [
        { state: "running" },
      ]);
      assert.deepEqual(
        yield* sql`SELECT last_run_status, run_count FROM scheduled_tasks WHERE task_id = ${task.id}`,
        [{ last_run_status: "running", run_count: 0 }],
      );
      assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_replay_keys`, 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_relay_deliveries`, 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_runs`, 0);

      const workers = new Map<string, Effect.Effect<void>>();
      yield* withService(
        ({ service, launches }) =>
          Effect.gen(function* () {
            yield* drainPendingDispatch(workers);
            assert.equal((yield* Queue.take(launches)).commandId, launch.commandId);
            yield* workers.get("webhook-coalescing")!;
            assert.equal(yield* Queue.size(launches), 0);
            assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_pending`, 0);
            const { runs } = yield* service.listRuns({ id: task.id });
            assert.lengthOf(runs, 1);
            assert.equal(runs[0]!.status, "succeeded");
            assert.equal((yield* service.find(task.id))?.runCount, 1);
          }),
        { ...routedService, sql, workers },
      );
    }),
  ),
);

it.effect("a strict webhook whose dispatch is only interrupted keeps its delivery claim", () => {
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, sql }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* coalescedTaskInput({ role: "report", strict: true }),
        );
        yield* service.triggerWebhook(requestFor(task));
        yield* TestClock.adjust("10 seconds");
        yield* drainPendingDispatch(workers);
        assert.deepEqual(yield* sql`SELECT state FROM scheduled_task_webhook_pending`, [
          { state: "running" },
        ]);
        assert.equal((yield* service.find(task.id))?.lastRunStatus, "running");
        assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_replay_keys`, 1);
        assert.lengthOf((yield* service.listRuns({ id: task.id })).runs, 0);
      }),
    { ...routedService, workers, launchCause: Cause.interrupt() },
  );
});

it.effect.each([
  ["failure", Cause.die(new Error("dispatch broke"))],
  [
    "failure with an interruption",
    Cause.combine(Cause.die(new Error("dispatch broke")), Cause.interrupt()),
  ],
] as const)("a strict webhook dispatch %s fails and releases its claim", ([, launchCause]) => {
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, sql }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* coalescedTaskInput({ role: "report", strict: true }),
        );
        yield* service.triggerWebhook(requestFor(task));
        yield* TestClock.adjust("10 seconds");
        yield* drainPendingDispatch(workers);
        const { runs } = yield* service.listRuns({ id: task.id });
        assert.lengthOf(runs, 1);
        assert.include(runs[0]!, { status: "failed", threadId: null });
        assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_pending`, 0);
        assert.lengthOf(yield* sql`SELECT 1 FROM scheduled_task_webhook_replay_keys`, 0);
      }),
    { ...routedService, workers, launchCause },
  );
});

it.effect("a strict webhook accepted before shutdown completes at the first receipt check", () =>
  withService(({ service, sql }) =>
    Effect.gen(function* () {
      const { task } = yield* shutDownDuringDispatch(
        sql,
        { role: "report", strict: true },
        routedService,
        (_, launch) => acceptLaunch(sql, launch),
      );
      const { runs } = yield* service.listRuns({ id: task.id });
      assert.lengthOf(runs, 1);
      assert.include(runs[0]!, { status: "succeeded", threadId: ThreadId.make("thread-1") });
      assert.deepEqual(runs[0]!.modelRoute, { role: "report", strict: true });
      const stored = yield* service.find(task.id);
      assert.deepEqual(
        [stored?.resolvedModelSelection, runs[0]!.resolvedModelSelection],
        [routedModel, routedModel],
      );
      assert.deepEqual(yield* sql`SELECT state FROM scheduled_task_webhook_pending`, [
        { state: "completed" },
      ]);
    }),
  ),
);

it.effect("restart keeps a strict webhook's saved model when only its receipt survived", () =>
  withService(({ sql }) =>
    Effect.gen(function* () {
      const route = { role: "report", strict: true } as const;
      const { task, launch } = yield* shutDownDuringDispatch(
        sql,
        route,
        routedService,
        () => Effect.void,
      );
      yield* acceptLaunch(sql, launch);
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const stored = yield* service.find(task.id);
            const { runs } = yield* service.listRuns({ id: task.id });
            assert.equal(stored?.lastRunStatus, "succeeded");
            assert.lengthOf(runs, 1);
            assert.deepInclude(runs[0]!, { status: "succeeded", modelRoute: route });
            assert.deepEqual(
              [stored?.resolvedModelSelection, runs[0]!.resolvedModelSelection],
              [routedModel, routedModel],
            );
          }),
        { sql, workers: new Map() },
      );
    }),
  ),
);

const originalRoute = { role: "report" };
const recordedRoute = {
  modelRoute: originalRoute,
  resolvedModelSelection: routedModel,
  modelRouteFallback: false,
  modelRouteError: null,
};
const unrecordedRoute = {
  modelRoute: null,
  resolvedModelSelection: null,
  modelRouteFallback: false,
  modelRouteError: null,
};

it.effect.each([
  {
    name: "its original route after the task's route was edited",
    route: originalRoute,
    edited: { role: "orchestrator" },
    options: routedService,
    expected: recordedRoute,
  },
  {
    name: "its original route after the task's route was cleared",
    route: originalRoute,
    edited: null,
    options: routedService,
    expected: recordedRoute,
  },
  {
    name: "no route after one was added to the task",
    route: undefined,
    edited: originalRoute,
    options: routedService,
    expected: unrecordedRoute,
  },
  {
    name: "the fallback its dispatch used",
    route: originalRoute,
    edited: originalRoute,
    options: {},
    expected: {
      modelRoute: originalRoute,
      resolvedModelSelection: null,
      modelRouteFallback: true,
      modelRouteError: "resolver not configured",
    },
  },
  {
    name: "no route for a running row saved without one",
    route: originalRoute,
    edited: originalRoute,
    options: routedService,
    forgetRecord: true,
    expected: unrecordedRoute,
  },
  {
    name: "its strict route",
    route: { role: "report", strict: true },
    edited: { role: "orchestrator" },
    options: routedService,
    strict: true,
    expected: { modelRoute: { role: "report", strict: true }, modelRouteFallback: false },
  },
])("replaying an accepted webhook reports $name", (testCase) =>
  withService(({ sql }) =>
    Effect.gen(function* () {
      const { task, launch } = yield* shutDownDuringDispatch(
        sql,
        testCase.route,
        testCase.options,
        (service, input) =>
          Effect.gen(function* () {
            yield* service.upsert(yield* coalescedTaskInput(testCase.edited));
            if (testCase.strict !== true) yield* acceptLaunch(sql, input);
          }).pipe(Effect.orDie),
      );
      if (testCase.forgetRecord === true) {
        yield* sql`UPDATE scheduled_tasks SET last_run_model_route_json = NULL,
          last_run_resolved_model_selection_json = NULL WHERE task_id = ${task.id}`;
      }
      const workers = new Map<string, Effect.Effect<void>>();
      yield* withService(
        ({ service, launches }) =>
          Effect.gen(function* () {
            if (testCase.strict === true) {
              yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running'`;
              yield* acceptLaunch(sql, launch);
            }
            yield* drainPendingDispatch(workers);
            assert.equal(yield* Queue.size(launches), 0);
            const { runs } = yield* service.listRuns({ id: task.id });
            const replayed = runs.find(({ status }) => status === "succeeded");
            assert.isDefined(replayed);
            assert.deepInclude(replayed!, testCase.expected as never);
            const stored = yield* service.find(task.id);
            assert.equal(stored?.lastRunStatus, "succeeded");
            assert.equal(
              stored?.modelRouteFallback,
              testCase.expected.modelRoute === null
                ? undefined
                : testCase.expected.modelRouteFallback,
            );
          }),
        { ...testCase.options, sql, workers },
      );
    }),
  ),
);

it.effect("replaying an older coalesced webhook keeps the newer run's details", () =>
  withService(({ sql }) =>
    Effect.gen(function* () {
      const { task, launch } = yield* shutDownDuringDispatch(
        sql,
        originalRoute,
        routedService,
        (_, input) => acceptLaunch(sql, input),
      );
      // Park the older window so the newer delivery owns the task's last run.
      const older = "delivery:relay:suspended";
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'pending', due_at = 1e15`;
      const workers = new Map<string, Effect.Effect<void>>();
      yield* withService(
        ({ service, launches }) =>
          Effect.gen(function* () {
            const body = new TextEncoder().encode('{"pull_request":{"url":"newer"}}');
            yield* service.triggerWebhook(
              requestFor(task, {
                body,
                bodyText: new TextDecoder().decode(body),
                relayDeliveryId: "newer",
              }),
            );
            yield* TestClock.adjust("10 seconds");
            yield* drainPendingDispatch(workers);
            assert.notEqual((yield* Queue.take(launches)).commandId, launch.commandId);
            const details = sql`SELECT last_run_at, last_run_webhook_delivery_id,
              last_run_model_route_json, last_run_resolved_model_selection_json,
              last_run_model_route_fallback, last_run_model_route_error
              FROM scheduled_tasks WHERE task_id = ${task.id}`;
            const newer = yield* details;
            assert.equal(newer[0]?.last_run_webhook_delivery_id, "delivery:relay:newer");

            const runCount = (yield* service.find(task.id))!.runCount;
            yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running', due_at = 0
              WHERE delivery_id = ${older}`;
            yield* service.triggerWebhook(requestFor(task, { relayDeliveryId: "wake" }));
            yield* drainPendingDispatch(workers);
            assert.lengthOf(
              yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${older}`,
              0,
            );
            assert.equal(yield* Queue.size(launches), 0);
            assert.deepEqual(yield* details, newer);
            assert.equal((yield* service.find(task.id))?.runCount, runCount + 1);
          }),
        { ...routedService, sql, workers },
      );
    }),
  ),
);
