import type { RoleRoutingScope } from "@t3tools/contracts/roleRouting";
import { useGT } from "gt-react";
import { type Ref, useState } from "react";
import { Button } from "~/components/ui/button";
import type { HistoryRow, RoleWrites, WriteStatus } from "./types";

export function SaveStatus({
  status,
  onRefresh,
}: {
  readonly status: WriteStatus;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  if (status === "saved") {
    return (
      <p role="status" className="text-sm text-success-foreground">
        {gt`Roles updated.`}
      </p>
    );
  }
  if (status === "failed" || status === "conflict") {
    return (
      <div
        role="alert"
        className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
      >
        <p>
          {status === "conflict"
            ? gt`Roles changed elsewhere. Review the reloaded configuration before trying again.`
            : gt`Could not confirm the change. Reload Roles to check the current configuration.`}
        </p>
        <Button variant="outline" size="sm-touch-md" onClick={onRefresh}>
          {gt`Reload Roles`}
        </Button>
      </div>
    );
  }
  return null;
}

export function ChangeReason({
  value,
  onChange,
  placeholder,
  inputRef,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string | undefined;
  readonly inputRef?: Ref<HTMLInputElement> | undefined;
}) {
  const gt = useGT();
  return (
    <label className="block text-xs font-medium text-muted-foreground">
      {gt`Reason`}
      <input
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        maxLength={4096}
        className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground md:min-h-9"
      />
    </label>
  );
}

export function RestoreScopePanel({
  row,
  scope,
  revision,
  onRestore,
  onRefresh,
}: {
  readonly row: HistoryRow;
  readonly scope: RoleRoutingScope;
  readonly revision: number;
  readonly onRestore: NonNullable<RoleWrites["rollback"]>;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const [reason, setReason] = useState("");
  const [status, setStatus] = useState<WriteStatus>("idle");
  if (!row.restore) return null;
  const { before } = row.restore;
  const inheritedFrom = scope.id.startsWith("project:") ? gt`Projects` : gt`Router defaults`;

  const restore = async () => {
    setStatus("saving");
    const outcome = await onRestore({
      scope: scope.id,
      expectRevision: revision,
      auditId: row.auditId,
      reason: reason.trim(),
    });
    setStatus(outcome);
    if (outcome === "saved") setReason("");
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
      {before === null ? (
        <p className="text-sm text-foreground">
          {gt`Reverts to inheriting ${{ parent: inheritedFrom }}.`}
        </p>
      ) : null}
      <div className="grid gap-2 md:grid-cols-2">
        <div className="min-w-0 rounded-md border border-border bg-background p-2">
          <h5 className="mb-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            {gt`Current scope`}
          </h5>
          <pre className="overflow-auto whitespace-pre-wrap break-words text-xs text-foreground">
            {JSON.stringify(scope.explicitEntry ?? null, null, 2)}
          </pre>
        </div>
        <div className="min-w-0 rounded-md border border-border bg-background p-2">
          <h5 className="mb-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            {gt`Scope after restore`}
          </h5>
          <pre className="overflow-auto whitespace-pre-wrap break-words text-xs text-foreground">
            {JSON.stringify(before, null, 2)}
          </pre>
        </div>
      </div>
      <fieldset disabled={status === "saving"} className="min-w-0 space-y-2">
        <ChangeReason value={reason} onChange={setReason} placeholder={gt`Reason (required)`} />
        <Button
          variant="default"
          size="sm-touch-md"
          disabled={!reason.trim()}
          onClick={() => void restore()}
        >
          {status === "saving" ? gt`Saving…` : gt`Restore scope`}
        </Button>
      </fieldset>
      <SaveStatus status={status} onRefresh={onRefresh} />
    </div>
  );
}

export function ScopeActionsPanel({
  scope,
  revision,
  writes,
  undo,
  onRefresh,
}: {
  readonly scope: RoleRoutingScope;
  readonly revision: number;
  readonly writes: RoleWrites;
  readonly undo: HistoryRow | undefined;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const [reason, setReason] = useState("");
  const [preset, setPreset] = useState(scope.preset);
  const [status, setStatus] = useState<WriteStatus>("idle");
  const [pendingAction, setPendingAction] = useState<"preset" | "reset" | null>(null);
  const [showUndo, setShowUndo] = useState(false);

  const apply = async (action: "preset" | "reset") => {
    const input = { scope: scope.id, expectRevision: revision, reason: reason.trim() };
    setStatus("saving");
    setPendingAction(action);
    const outcome =
      action === "preset"
        ? await writes.setPreset?.({ ...input, preset })
        : await writes.resetScope?.(input);
    setPendingAction(null);
    setStatus(outcome ?? "failed");
    if (outcome === "saved") setReason("");
  };

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-3.5">
      {writes.setPreset || writes.resetScope ? (
        <fieldset disabled={status === "saving"} className="min-w-0 space-y-3">
          <div className="grid gap-3 sm:grid-cols-[auto_1fr] sm:items-end">
            {writes.setPreset ? (
              <label className="block text-xs font-medium text-muted-foreground">
                {gt`Preset`}
                <select
                  value={preset}
                  onChange={(event) =>
                    setPreset(event.target.value === "neon-orch" ? "neon-orch" : "current")
                  }
                  className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground md:min-h-9 sm:w-40"
                >
                  <option value="current">current</option>
                  <option value="neon-orch">neon-orch</option>
                </select>
              </label>
            ) : null}
            <ChangeReason value={reason} onChange={setReason} placeholder={gt`Reason (required)`} />
          </div>
          <div className="flex flex-wrap gap-2">
            {writes.setPreset ? (
              <Button
                variant="outline"
                size="sm-touch-md"
                disabled={!reason.trim()}
                onClick={() => void apply("preset")}
              >
                {status === "saving" && pendingAction === "preset"
                  ? gt`Applying preset…`
                  : gt`Apply preset`}
              </Button>
            ) : null}
            {writes.resetScope ? (
              <Button
                variant="outline"
                size="sm-touch-md"
                disabled={!reason.trim()}
                onClick={() => void apply("reset")}
              >
                {status === "saving" && pendingAction === "reset"
                  ? gt`Resetting scope…`
                  : gt`Reset scope`}
              </Button>
            ) : null}
            {undo && writes.rollback ? (
              <Button
                variant="ghost"
                size="sm-touch-md"
                onClick={() => setShowUndo((previous) => !previous)}
              >
                {gt`Undo last change`}
              </Button>
            ) : null}
          </div>
        </fieldset>
      ) : undo && writes.rollback ? (
        <Button
          variant="ghost"
          size="sm-touch-md"
          onClick={() => setShowUndo((previous) => !previous)}
        >
          {gt`Undo last change`}
        </Button>
      ) : null}
      <SaveStatus status={status} onRefresh={onRefresh} />
      {showUndo && undo && writes.rollback ? (
        <RestoreScopePanel
          key={undo.auditId}
          row={undo}
          scope={scope}
          revision={revision}
          onRestore={writes.rollback}
          onRefresh={onRefresh}
        />
      ) : null}
    </div>
  );
}
