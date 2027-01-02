import {
  AuthHaloWatchRowsScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { type EnvironmentRpcSuccess, requestGuarded } from "../rpc/client.ts";
import { createEnvironmentCatalogAtoms, enabledEnvironmentIds } from "./connections.ts";
import {
  createEnvironmentQueryAtomFamily,
  environmentConnectionAtom,
  environmentSessionGenerationAtom,
  provideEnvironmentRpcPermissions,
} from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

type Summary = EnvironmentRpcSuccess<typeof WS_METHODS.haloWatchSummary>;
type SummaryRead =
  | Summary
  | {
      readonly state: "unreachable";
      readonly enabled: boolean;
    };

export const haloWatchCopy = {
  watch: msg("Halo Watch"),
  open: msg("Open in Halo"),
  disabled: msg("Watch is disabled on this environment."),
  unavailable: msg("Watch unavailable"),
  loading: msg("Loading Halo Watch…"),
  noList: msg("No saved Watch list yet."),
  old: msg("The saved Watch list is out of date."),
  checkFailed: msg("The last Watch check failed."),
  nothingUrgent: msg("Nothing urgent"),
  urgentCount: (count: number) => msg`Urgent tickets: ${{ count }}`,
  lastKnownCount: (count: number) => msg`Urgent tickets (last known): ${{ count }}`,
  lastCheck: (time: string) => msg`Last successful check: ${{ time }}`,
};

const watchTimeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  dateStyle: "medium",
  timeStyle: "short",
});

export function presentHaloWatchSummary(summary: SummaryRead | null) {
  const list = summary && "open_url" in summary ? summary : null;
  const state = summary?.state ?? "loading";
  const enabled =
    state !== "loading" &&
    state !== "disabled" &&
    (summary?.state !== "unreachable" || summary.enabled);
  const lastKnown = state === "old" || state === "check-failed";
  const urgentCount = list?.urgent_count ?? null;
  const checkedAt = list?.checked_at ?? null;
  return {
    enabled,
    state,
    urgentCount,
    lastKnown,
    badge: state === "urgent" ? urgentCount : null,
    openUrl: list?.open_url ?? null,
    checkedAt,
    checkTime: checkedAt === null ? null : `${watchTimeFormat.format(Date.parse(checkedAt))} ET`,
    statusMessage:
      state === "disabled"
        ? haloWatchCopy.disabled
        : state === "loading"
          ? haloWatchCopy.loading
          : state === "no-list"
            ? haloWatchCopy.noList
            : state === "old"
              ? haloWatchCopy.old
              : state === "check-failed"
                ? haloWatchCopy.checkFailed
                : state === "nothing-urgent"
                  ? haloWatchCopy.nothingUrgent
                  : state === "urgent"
                    ? null
                    : haloWatchCopy.unavailable,
  };
}

export type HaloWatchSummaryView = ReturnType<typeof presentHaloWatchSummary>;
const UNREACHABLE = { state: "unreachable", enabled: false } as const;

const summaryWasEnabled = (summary: SummaryRead) =>
  summary.state !== "disabled" && (summary.state !== "unreachable" || summary.enabled);

export function createHaloWatchAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const catalog = createEnvironmentCatalogAtoms(runtime);
  const { sessionSnapshotAtom, sessionStateAtom } = createEnvironmentSessionAtoms(runtime);
  const watchSummary = createEnvironmentQueryAtomFamily(runtime, {
    label: "halo-watch-summary",
    idleTtlMs: 0,
    refreshIntervalMs: 60_000,
    isFinal: (summary: SummaryRead) => !summaryWasEnabled(summary),
    execute: Effect.fn("HaloWatch.summary")(function* (
      _generation: number,
      _emit,
      previous: Option.Option<SummaryRead>,
    ) {
      const registry = yield* AtomRegistry.AtomRegistry;
      return yield* requestGuarded(WS_METHODS.haloWatchSummary, {}).pipe(
        provideEnvironmentRpcPermissions(runtime, registry),
        Effect.catchCause(() =>
          Effect.succeed<SummaryRead>({
            state: "unreachable",
            enabled: Option.exists(previous, summaryWasEnabled),
          }),
        ),
      );
    }),
  });
  const watchRows = createEnvironmentQueryAtomFamily(runtime, {
    label: "halo-watch-rows",
    idleTtlMs: 0,
    execute: Effect.fn("HaloWatch.rows")(function* (_target: {
      readonly generation: number;
      readonly checkedAt: string | null;
    }) {
      const registry = yield* AtomRegistry.AtomRegistry;
      return yield* requestGuarded(WS_METHODS.haloWatchRows, {}).pipe(
        provideEnvironmentRpcPermissions(runtime, registry),
      );
    }),
  });

  const generationAtom = (environmentId: EnvironmentId) =>
    environmentSessionGenerationAtom(runtime, environmentId);

  const authorizationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      const snapshot = get(sessionSnapshotAtom(environmentId));
      if (connection?.[0].phase !== "connected") return "disconnected";
      if (snapshot._tag !== "Success" || snapshot.waiting) {
        const session = get(sessionStateAtom(environmentId));
        return session._tag === "Failure" ? "denied" : "pending";
      }
      const transport = Option.getOrUndefined(connection[1]);
      if (transport !== snapshot.value.transport) return "pending";
      const { session } = snapshot.value;
      if (!sessionGrantsScope(session, AuthOrchestrationReadScope)) return "denied";
      return sessionGrantsScope(session, AuthHaloWatchRowsScope) ? "rows" : "summary";
    }),
  );

  const summary = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const authorization = get(authorizationAtom(environmentId));
      if (authorization === "pending") return presentHaloWatchSummary(null);
      if (authorization === "denied" || authorization === "disconnected") {
        return presentHaloWatchSummary(UNREACHABLE);
      }
      const answer = get(
        watchSummary({ environmentId, input: get(generationAtom(environmentId)) }),
      );
      return presentHaloWatchSummary(
        answer._tag === "Success" ? answer.value : answer._tag === "Failure" ? UNREACHABLE : null,
      );
    }),
  );

  const environmentsAtom = Atom.make((get) => {
    const current = get(catalog.catalogValueAtom);
    return Array.from(enabledEnvironmentIds(current), (environmentId) => ({
      environmentId,
      label: current.entries.get(environmentId)?.target.label ?? environmentId,
      view: get(summary(environmentId)),
    }));
  });
  const navigationAtom = Atom.make((get) => {
    const environments = get(environmentsAtom);
    return (
      environments.find(({ view }) => view.badge !== null) ??
      environments.find(({ view }) => view.enabled)
    );
  });

  const rowsAllowed = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(authorizationAtom(environmentId)) === "rows"),
  );

  return {
    environmentsAtom,
    navigationAtom,
    summary,
    generationAtom,
    rowsAllowed,
    rows: watchRows,
  };
}
