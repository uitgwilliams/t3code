import * as DateTime from "effect/DateTime";
// oxlint-disable effecttsgo/node-builtin-import -- The child inherits only the named authority descriptor.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import { DeskReservation, DeskReservationGrant } from "@t3tools/contracts/desk";

import { withDeskAuthorityPipe } from "./DeskAuthorityPipe.ts";
import { canonicalDeskJson, deskMac, parseDeskJson } from "./DeskJson.ts";

export const terminalRelayStates = [
  "acknowledged",
  "declined",
  "expired",
  "cancelled",
  "orphaned",
] as const;
export type TerminalRelayState = (typeof terminalRelayStates)[number];

export type ClosureResult =
  | { readonly kind: "closed" | "missing"; readonly observedGrantIds: ReadonlyArray<string> }
  | { readonly kind: "disabled" | "retry" }
  | { readonly kind: "removed" }
  | { readonly kind: "anomaly"; readonly reason: string };

interface Binding {
  readonly projectId: string;
  readonly itemId: string;
  readonly handoffKey: string;
  readonly deskGeneration: number;
  readonly now: number;
}

const readHandoffResult = Schema.decodeUnknownSync(
  Schema.Struct({
    outcome: Schema.Literal("reserved"),
    reservation: DeskReservation,
    grant: DeskReservationGrant,
  }),
);

export function makeDeskRouterBridge(
  executable: string,
  environmentId: string,
  serverInstanceId: string,
) {
  const call = (
    argv: ReadonlyArray<string>,
    input: Binding,
    fields: Record<string, unknown>,
  ): Promise<{
    readonly code: number | null;
    readonly response: Record<string, unknown>;
  } | null> => {
    const key = NodeCrypto.randomBytes(32);
    const body = {
      version: 1,
      environmentId,
      serverInstanceId,
      projectId: input.projectId,
      itemId: input.itemId,
      handoffKey: input.handoffKey,
      deskGeneration: input.deskGeneration,
      issuedAt: DateTime.formatIso(DateTime.makeUnsafe(input.now)),
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(input.now + 30_000)),
      nonce: NodeCrypto.randomBytes(16).toString("hex"),
      ...fields,
    };
    const envelope = canonicalDeskJson({ ...body, mac: deskMac(key, canonicalDeskJson(body)) });
    if (Buffer.byteLength(envelope) > 4096) return Promise.resolve(null);
    try {
      return withDeskAuthorityPipe(key, (fd) => {
        const env = { ...process.env };
        delete env.T3CODE_THREAD_ID;
        const child = NodeChildProcess.spawn(
          executable,
          [
            ...argv,
            "--server-authority-fd",
            "3",
            ...(fields.operation === "resolve_removed_project_handoff"
              ? ["--removed-project-maintenance"]
              : []),
          ],
          {
            env,
            shell: false,
            stdio: ["pipe", "pipe", "ignore", fd],
            timeout: 15_000,
            killSignal: "SIGKILL",
          },
        );
        const { stdin, stdout } = child;
        if (stdin === null || stdout === null) {
          child.kill("SIGKILL");
          return Promise.resolve(null);
        }
        return new Promise((resolve) => {
          let length = 0;
          const chunks: Buffer[] = [];
          stdout.on("data", (chunk: Buffer) => {
            length += chunk.length;
            if (length > 65_536) child.kill("SIGKILL");
            else chunks.push(chunk);
          });
          stdin.on("error", () => resolve(null));
          child.on("error", () => resolve(null));
          child.on("close", (code) => {
            try {
              resolve(
                length > 65_536 ? null : { code, response: parseDeskJson(Buffer.concat(chunks)) },
              );
            } catch {
              resolve(null);
            }
          });
          stdin.end(envelope + "\n");
        });
      });
    } catch {
      return Promise.resolve(null);
    } finally {
      key.fill(0);
    }
  };

  return {
    async resolve(
      input: Binding & { readonly outcome: TerminalRelayState },
      maintenance: boolean,
    ): Promise<ClosureResult> {
      const result = await call(
        [
          "resolve",
          "--handoff-key",
          input.handoffKey,
          "--project",
          input.projectId,
          "--id",
          input.itemId,
          "--outcome",
          input.outcome,
        ],
        input,
        {
          operation: maintenance ? "resolve_removed_project_handoff" : "resolve_handoff",
          outcome: input.outcome,
        },
      );
      if (result === null) return { kind: "retry" };
      const { code, response } = result;
      const { outcome, resolved, reason } = response;
      const ids: unknown = response.observedGrantIds ?? [];
      if (
        !Array.isArray(ids) ||
        ids.some((id) => typeof id !== "string" || id.length === 0) ||
        new Set(ids).size !== ids.length
      )
        return { kind: "retry" };
      if (
        code === 0 &&
        outcome === "resolved" &&
        resolved === true &&
        (reason === "resolved" || reason === "already-resolved")
      ) {
        return { kind: "closed", observedGrantIds: ids };
      }
      if (code === 1 && outcome === "disabled" && resolved === false) return { kind: "disabled" };
      if (code === 1 && outcome === "rejected" && resolved === false) {
        switch (reason) {
          case "pilot_project_removed":
            return { kind: "removed" };
          case "unbound_digest_entry":
            return { kind: "missing", observedGrantIds: ids };
          case "unlinked_digest_entry":
          case "handoff_key_mismatch":
          case "handoff_outcome_conflict":
            return { kind: "anomaly", reason };
        }
      }
      return { kind: "retry" };
    },
    async cardHandoff(
      input: Binding & { readonly pmThreadId: string; readonly cardKind: "user_input" },
      spec: Record<string, unknown>,
    ) {
      const result = await call(
        [
          "card-handoff",
          "--project",
          input.projectId,
          "--pm-thread",
          input.pmThreadId,
          "--kind",
          input.cardKind,
          "--handoff-key",
          input.handoffKey,
          "--item-id",
          input.itemId,
          "--desk-generation",
          String(input.deskGeneration),
          "--spec",
          canonicalDeskJson(spec),
        ],
        input,
        { operation: "card_handoff", pmThreadId: input.pmThreadId, cardKind: input.cardKind },
      );
      if (result?.code !== 0) return null;
      try {
        const decoded = readHandoffResult(result.response);
        const { reservation, grant } = decoded;
        if (
          reservation.environmentId !== environmentId ||
          reservation.projectId !== input.projectId ||
          reservation.pmThreadId !== input.pmThreadId ||
          reservation.cardKind !== input.cardKind ||
          reservation.handoffKey !== input.handoffKey ||
          reservation.itemId !== input.itemId ||
          reservation.deskGeneration !== input.deskGeneration ||
          grant.operation !== "create" ||
          grant.reservationId !== input.handoffKey ||
          grant.deskGeneration !== input.deskGeneration
        ) {
          return null;
        }
        return decoded;
      } catch {
        return null;
      }
    },
  };
}
