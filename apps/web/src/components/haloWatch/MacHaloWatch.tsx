import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopHaloWatchBridge, HaloWatchNativeResult } from "@t3tools/contracts/ipc";
import type { HaloWatchRows } from "@t3tools/contracts/rpc";
import { msg, useMessages } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { haloWatch } from "../../state/haloWatch";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { OpenInHalo } from "./OpenInHalo";
import { SavedWatchRows } from "./SavedWatchRows";

type NativeStatus = Awaited<ReturnType<DesktopHaloWatchBridge["status"]>>;
type Ticket = Extract<HaloWatchNativeResult, { status: "ticket" }>["ticket"];

const copy = {
  signIn: msg("Sign in to Halo"),
  signInAgain: msg("Sign in to Halo again"),
  signOut: msg("Sign out of Halo"),
  signingIn: msg("Finish signing in in your browser."),
  portInUse: msg("Halo sign-in port 47831 is busy. Wait about 30 seconds and try again."),
  signInTimedOut: msg("Halo sign-in timed out. Try signing in again."),
  signInRejected: msg("Halo sign-in did not complete."),
  scopeRejected: msg("Halo did not grant read-only ticket access."),
  ticketUnavailable: msg("Ticket unavailable in Halo."),
  loadingTicket: msg("Reading ticket from Halo…"),
  disclosure: msg(
    "Ticket text is fetched directly from Halo and shown on your Mac in a G3 page connected to uit-gwserver. G3 is designed to keep your sign-in token on the Mac and avoid sending ticket text to the server. A compromised page could send the text out, and software that can see your screen could see it.",
  ),
};

const emptySubscription = () => () => {};

export function MacHaloWatch({
  environmentId,
  checkedAt,
}: {
  environmentId: EnvironmentId;
  checkedAt: string | null;
}) {
  const bridge = window.desktopBridge?.haloWatch;
  const available = useSyncExternalStore(
    bridge?.onAvailabilityChange ?? emptySubscription,
    bridge?.isAvailable ?? (() => false),
    () => false,
  );
  if (!bridge || !available) return null;
  return <AvailableMacWatch bridge={bridge} environmentId={environmentId} checkedAt={checkedAt} />;
}

function AvailableMacWatch({
  bridge,
  environmentId,
  checkedAt,
}: {
  bridge: DesktopHaloWatchBridge;
  environmentId: EnvironmentId;
  checkedAt: string | null;
}) {
  const rowsAllowed = useAtomValue(haloWatch.rowsAllowed(environmentId));
  const generation = useAtomValue(haloWatch.generationAtom(environmentId));
  if (!rowsAllowed) return null;
  return (
    <AuthorizedMacWatch
      key={generation}
      bridge={bridge}
      environmentId={environmentId}
      generation={generation}
      checkedAt={checkedAt}
    />
  );
}

function AuthorizedMacWatch({
  bridge,
  environmentId,
  generation,
  checkedAt,
}: {
  bridge: DesktopHaloWatchBridge;
  environmentId: EnvironmentId;
  generation: number;
  checkedAt: string | null;
}) {
  const result = useAtomValue(haloWatch.rows({ environmentId, input: { generation, checkedAt } }));
  if (result._tag !== "Success" || !("tickets" in result.value)) return null;
  return <MacWatchSession bridge={bridge} rows={result.value} />;
}

type Detail =
  | { readonly state: "loading" | "unavailable" }
  | { readonly state: "ticket"; readonly ticket: Ticket; readonly displayUntil: number };

async function nativeOperation(operation: () => Promise<NativeStatus>): Promise<NativeStatus> {
  return operation().catch(() => "unavailable");
}

function MacWatchSession({
  bridge,
  rows,
}: {
  bridge: DesktopHaloWatchBridge;
  rows: typeof HaloWatchRows.Type;
}) {
  const m = useMessages();
  const [status, setStatus] = useState<NativeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsRenewal, setNeedsRenewal] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null);
  const lifetime = useRef({ active: false, session: 0, ticket: 0 });
  const displayUntil = detail?.state === "ticket" ? detail.displayUntil : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The native grant can revoke a mounted session while an IPC read is pending.
  useLayoutEffect(() => {
    const current = lifetime.current;
    current.active = true;
    const revoke = () => {
      if (bridge.isAvailable()) return;
      current.session++;
      current.ticket++;
      setDetail(null);
      setStatus("unavailable");
    };
    const unsubscribe = bridge.onAvailabilityChange(revoke);
    return () => {
      current.active = false;
      current.session++;
      current.ticket++;
      unsubscribe();
    };
  }, [bridge]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sign-in completes in the native helper, outside this view.
  useEffect(() => {
    const current = lifetime.current;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function synchronizeStatus() {
      const session = current.session;
      const next = await nativeOperation(bridge.status);
      if (cancelled || !current.active || session !== current.session) return;
      if (next !== "signedIn") {
        current.ticket++;
        setDetail(null);
      }
      if (status === "signedIn" && next === "signedOut") setNeedsRenewal(true);
      setStatus(next);
      if (next === "signingIn" || next === "signedIn") {
        timer = setTimeout(() => void synchronizeStatus(), next === "signingIn" ? 1_000 : 15_000);
      }
    }
    if (!busy) void synchronizeStatus();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [bridge, busy, status]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resume and visibility events can outlive the renderer's timers.
  useEffect(() => {
    const current = lifetime.current;
    const clear = () => {
      current.ticket++;
      setDetail(null);
    };
    const onHidden = () => {
      if (document.hidden) clear();
    };
    document.addEventListener("visibilitychange", onHidden);
    const unsubscribe = window.desktopBridge?.onSystemResume?.(clear);
    return () => {
      unsubscribe?.();
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Match the native display deadline while a ticket is open.
  useLayoutEffect(() => {
    if (displayUntil === null) return;
    const timer = setTimeout(
      () => {
        lifetime.current.ticket++;
        setDetail(null);
        setNeedsRenewal(true);
      },
      Math.max(0, displayUntil - performance.now()),
    );
    return () => clearTimeout(timer);
  }, [displayUntil]);

  function closeDetail() {
    lifetime.current.ticket++;
    setDetail(null);
  }

  async function changeSession(operation: "signIn" | "signOut") {
    if (busy || !bridge.isAvailable()) return;
    const current = lifetime.current;
    const session = ++current.session;
    closeDetail();
    setBusy(true);
    if (operation === "signIn") setNeedsRenewal(true);
    const next = await nativeOperation(bridge[operation]);
    if (!current.active || current.session !== session || !bridge.isAvailable()) return;
    setStatus(next);
    setBusy(false);
  }

  async function readTicket(id: number) {
    if (status !== "signedIn" || busy || !bridge.isAvailable()) return;
    const current = lifetime.current;
    const session = current.session;
    const ticket = ++current.ticket;
    const startedAt = performance.now();
    setDetail({ state: "loading" });
    const result = await bridge.readTicket(id).catch(() => ({ status: "requestFailed" }) as const);
    if (
      !current.active ||
      current.session !== session ||
      current.ticket !== ticket ||
      !bridge.isAvailable() ||
      document.hidden
    )
      return;

    if (result.status === "ticket" && result.ticket.id === id) {
      const deadline = startedAt + result.displayLifetimeMs;
      if (performance.now() < deadline) {
        setDetail({ state: "ticket", ticket: result.ticket, displayUntil: deadline });
        return;
      }
      closeDetail();
      setNeedsRenewal(true);
    } else if (result.status === "signedOut" || result.status === "unavailable") {
      closeDetail();
      setStatus(result.status);
      setNeedsRenewal(true);
    } else {
      setDetail({ state: "unavailable" });
    }
  }

  if (status === null || status === "unavailable") return null;

  const signingIn = status === "signingIn";
  const signedIn = status === "signedIn";
  const sessionMessage = signingIn
    ? copy.signingIn
    : status === "portInUse"
      ? copy.portInUse
      : status === "signInTimedOut"
        ? copy.signInTimedOut
        : status === "signInRejected"
          ? copy.signInRejected
          : status === "scopeRejected"
            ? copy.scopeRejected
            : null;

  return (
    <section className="grid gap-4 border-t pt-5">
      <div className="grid gap-2">
        <div className="flex flex-wrap gap-2">
          {signedIn || signingIn ? (
            <Button variant="outline" disabled={busy} onClick={() => void changeSession("signOut")}>
              {m(signingIn ? msg("Cancel sign-in") : copy.signOut)}
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => void changeSession("signIn")}>
              {m(needsRenewal ? copy.signInAgain : copy.signIn)}
            </Button>
          )}
        </div>
        {sessionMessage && (
          <p role="status" className="text-sm">
            {m(sessionMessage)}
          </p>
        )}
        <p className="text-sm text-muted-foreground">{m(copy.disclosure)}</p>
      </div>
      {detail && (
        <section
          aria-label={m(msg("Halo ticket detail"))}
          className="grid gap-3 rounded-lg border p-4 select-none"
          onCopy={(event) => event.preventDefault()}
          onCut={(event) => event.preventDefault()}
          onDragStart={(event) => event.preventDefault()}
        >
          <div className="flex justify-end">
            <Button variant="ghost" size="sm" onClick={closeDetail}>
              {m(msg("Close"))}
            </Button>
          </div>
          {detail.state === "ticket" ? (
            <>
              <h2
                className="font-semibold wrap-anywhere"
                dir={textDirection(detail.ticket.summary)}
              >
                {detail.ticket.summary}
              </h2>
              <p
                className="text-sm whitespace-pre-wrap wrap-anywhere"
                dir={textDirection(detail.ticket.details)}
              >
                {detail.ticket.details}
              </p>
              <div>
                <OpenInHalo url={detail.ticket.openUrl} />
              </div>
            </>
          ) : (
            <p role="status">
              {m(detail.state === "loading" ? copy.loadingTicket : copy.ticketUnavailable)}
            </p>
          )}
        </section>
      )}
      <SavedWatchRows
        data={rows}
        canRead={signedIn && !busy && detail?.state !== "loading"}
        onRead={(id) => void readTicket(id)}
      />
    </section>
  );
}
