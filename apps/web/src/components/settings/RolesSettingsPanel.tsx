import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  RoleRoutingScopeId,
  type RoleRoutingRole,
  type RoleRoutingValidateDraftInput,
  type RoleRoutingValidateDraftResult,
  type RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  resolveRoleRoutingCache,
  rolesForScope,
  rolesSelection,
  type CachedRoleRoutingView,
} from "@t3tools/client-runtime/state/server";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScopeDenied } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { RoleEditorSheet } from "./roles/RoleEditorSheet";
import { RolesHistoryTab } from "./roles/RolesHistoryTab";
import { RolesLiveTab } from "./roles/RolesLiveTab";
import { formatRoleLabel, isInheritedScope, writeResult, type RoleWrites } from "./roles/types";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

const isValidScopeId = Schema.is(RoleRoutingScopeId);

export function RolesSettingsContent(props: {
  environmentLabel: string;
  requestedScope: string | undefined;
  hash: string;
  data: RoleRoutingView | null;
  error: string | null;
  denied: boolean;
  canValidateDraft: boolean;
  isQueryPending?: boolean;
  onRefresh: () => void;
  writes?: RoleWrites;
  onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult | null>;
  selectScope: (scope: string) => void;
  selectAnchor: (hash: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const isPhone = useMediaQuery("max-md");
  const data = props.denied ? null : props.data;
  const hash = props.hash.replace(/^#/, "");
  const isHistoryTab = hash === "history";
  const requestedRole = hash.startsWith("role-") ? hash.slice(5) : undefined;
  const selection = data && rolesSelection(data, props.requestedScope, requestedRole);
  const scope = selection?.scope;
  const snapshot = data?.snapshot.status === "available" ? data.snapshot : undefined;
  const writes =
    !isPhone && data?.writeSupported && snapshot && !snapshot.invalid && !snapshot.handEdited
      ? props.writes
      : undefined;
  const isReadOnly = isPhone || !writes;

  const [sheetState, setSheetState] = useState<{
    readonly roleId: RoleRoutingRole | null;
    readonly dismissedHashRole: string | undefined;
  }>({ roleId: null, dismissedHashRole: undefined });

  if (
    sheetState.dismissedHashRole !== undefined &&
    selection?.role !== sheetState.dismissedHashRole
  ) {
    setSheetState({ roleId: sheetState.roleId, dismissedHashRole: undefined });
  }

  const activeSheetRole: RoleRoutingRole | null =
    !isPhone && !isHistoryTab && scope
      ? (sheetState.roleId ??
        (selection?.role && selection.role !== sheetState.dismissedHashRole
          ? selection.role
          : null))
      : null;

  const historyById = new Map(data?.history?.map((row) => [row.auditId, row]) ?? []);
  const undo = scope?.lastAuditId ? historyById.get(scope.lastAuditId) : undefined;
  const assignments = scope ? rolesForScope(scope, data?.catalog ?? null, m) : [];
  const coreLabelById = new Map<RoleRoutingRole, string>(
    assignments.map((role) => [role.id, role.label]),
  );
  const inheritedBoardNames = (selection?.scopes ?? [])
    .filter(isInheritedScope)
    .map((board) => board.label ?? board.id);

  const openRoleEditor = (roleId: RoleRoutingRole) => {
    setSheetState({ roleId, dismissedHashRole: undefined });
  };

  const closeRoleEditor = () => {
    setSheetState({ roleId: null, dismissedHashRole: selection?.role });
    if (requestedRole !== undefined) {
      props.selectAnchor("");
    }
  };

  const handleSelectScope = (scopeId: string) => {
    setSheetState({ roleId: null, dismissedHashRole: selection?.role });
    props.selectScope(scopeId);
  };

  const handleSelectTab = (tabHash: string) => {
    setSheetState({ roleId: null, dismissedHashRole: selection?.role });
    props.selectAnchor(tabHash);
  };

  const description = (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span>
        {snapshot
          ? gt`Model routing on ${{ environment: props.environmentLabel }} · config revision ${{ revision: snapshot.revision }}`
          : gt`Model routing on ${{ environment: props.environmentLabel }}`}
      </span>
      {data && isReadOnly ? (
        <Badge variant="outline" size="sm">
          {gt`Read-only`}
        </Badge>
      ) : null}
    </span>
  );

  return (
    <SettingsPageContainer width="expanded">
      <SettingsSection
        id="roles"
        variant="plain"
        title={gt`Roles`}
        description={description}
        headerAction={
          data && !isPhone ? (
            <Button variant="outline" size="sm-touch-md" onClick={props.onRefresh}>
              <RefreshCwIcon />
              {gt`Refresh`}
            </Button>
          ) : undefined
        }
      >
        <div className="space-y-4 px-3 sm:px-4">
          {!data ? (
            <p role="status" className="text-sm text-muted-foreground">
              {props.error || props.denied
                ? gt`Could not read Roles from this environment.`
                : gt`Loading Roles…`}
            </p>
          ) : (
            <>
              <nav
                role="tablist"
                aria-label={gt`Roles view`}
                className="flex gap-5 border-b border-border"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={!isHistoryTab}
                  onClick={() => handleSelectTab("")}
                  className={cn(
                    "-mb-px min-h-11 border-b-2 px-0.5 py-2 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring md:min-h-10",
                    !isHistoryTab
                      ? "border-primary text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  {gt`Live`}
                </button>
                {/* Room for Target and Remaining tabs (G1d) */}
                <button
                  type="button"
                  role="tab"
                  aria-selected={isHistoryTab}
                  onClick={() => handleSelectTab("history")}
                  className={cn(
                    "-mb-px min-h-11 border-b-2 px-0.5 py-2 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring md:min-h-10",
                    isHistoryTab
                      ? "border-primary text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  {gt`History`}
                </button>
              </nav>

              {selection?.scopeFallback ? (
                <p
                  role="status"
                  className="text-sm text-muted-foreground"
                >{gt`This scope is unavailable. Showing General.`}</p>
              ) : null}
              {selection?.roleFallback ? (
                <p
                  role="status"
                  className="text-sm text-muted-foreground"
                >{gt`This role is unavailable. Showing the Roles overview.`}</p>
              ) : null}

              {isHistoryTab ? (
                <RolesHistoryTab
                  data={data}
                  snapshotRevision={snapshot?.revision}
                  scopes={selection?.scopes ?? []}
                  writes={writes}
                  onRefresh={props.onRefresh}
                />
              ) : (
                <RolesLiveTab
                  data={data}
                  scopes={selection?.scopes ?? []}
                  scope={scope}
                  writes={writes}
                  undo={undo}
                  canValidateDraft={props.canValidateDraft}
                  isPhone={isPhone}
                  isQueryPending={props.isQueryPending ?? false}
                  targetedRoleId={selection?.role}
                  onClearRoleAnchor={() => {
                    if (requestedRole !== undefined) {
                      props.selectAnchor("");
                    }
                  }}
                  onSelectScope={handleSelectScope}
                  onOpenRoleEditor={openRoleEditor}
                  onRefresh={props.onRefresh}
                />
              )}

              <RoleEditorSheet
                open={activeSheetRole !== null}
                roleId={activeSheetRole}
                roleLabel={
                  activeSheetRole ? formatRoleLabel(activeSheetRole, coreLabelById, m) : ""
                }
                scope={scope}
                data={data}
                inheritedBoardNames={inheritedBoardNames}
                canValidateDraft={props.canValidateDraft}
                isQueryPending={props.isQueryPending ?? false}
                onValidateDraft={props.onValidateDraft}
                onSave={writes?.setRole}
                onRefresh={props.onRefresh}
                onClose={closeRoleEditor}
              />
            </>
          )}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

export function RolesSettingsPanel(props: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  requestedScope: string | undefined;
  hash: string;
  selectScope: (scope: string) => void;
  selectAnchor: (hash: string) => void;
}) {
  const m = useMessages();
  const denied = useEnvironmentScopeDenied(props.environmentId, AuthOrchestrationReadScope);
  const canValidateDraft = useAtomValue(
    serverEnvironment.validateRolesDraft.permissionAtom(props.environmentId),
  );
  const validateDraft = useAtomCommand(serverEnvironment.validateRolesDraft, {
    reportFailure: false,
  });
  const setRole = useAtomCommand(serverEnvironment.setRoleRoutingRole, { reportFailure: false });
  const setPreset = useAtomCommand(serverEnvironment.setRoleRoutingPreset, {
    reportFailure: false,
  });
  const resetScope = useAtomCommand(serverEnvironment.resetRoleRoutingScope, {
    reportFailure: false,
  });
  const rollback = useAtomCommand(serverEnvironment.rollbackRoleRouting, { reportFailure: false });
  const canSetRole = useAtomValue(
    serverEnvironment.setRoleRoutingRole.permissionAtom(props.environmentId),
  );
  const canSetPreset = useAtomValue(
    serverEnvironment.setRoleRoutingPreset.permissionAtom(props.environmentId),
  );
  const canReset = useAtomValue(
    serverEnvironment.resetRoleRoutingScope.permissionAtom(props.environmentId),
  );
  const canRollback = useAtomValue(
    serverEnvironment.rollbackRoleRouting.permissionAtom(props.environmentId),
  );
  const queryScope =
    props.requestedScope && isValidScopeId(props.requestedScope) ? props.requestedScope : undefined;
  const query = useEnvironmentQuery(
    denied
      ? null
      : serverEnvironment.roles({
          environmentId: props.environmentId,
          input: queryScope ? { scope: queryScope } : {},
        }),
    m,
  );
  const [cached, setCached] = useState<CachedRoleRoutingView<EnvironmentId> | null>(null);
  const { nextCache, visibleData: data } = resolveRoleRoutingCache(cached, {
    environmentId: props.environmentId,
    denied,
    data: query.data,
    error: query.error,
  });
  if (nextCache !== cached) {
    setCached(nextCache);
  }
  const finishWrite = (response: Parameters<typeof writeResult>[0]) => {
    const result = writeResult(response);
    if (result === "saved" || result === "conflict") query.refresh();
    return result;
  };
  const environmentId = props.environmentId;
  const writes: RoleWrites | undefined =
    canSetRole || canSetPreset || canReset || canRollback
      ? {
          ...(canSetRole
            ? { setRole: async (input) => finishWrite(await setRole({ environmentId, input })) }
            : {}),
          ...(canSetPreset
            ? { setPreset: async (input) => finishWrite(await setPreset({ environmentId, input })) }
            : {}),
          ...(canReset
            ? {
                resetScope: async (input) =>
                  finishWrite(await resetScope({ environmentId, input })),
              }
            : {}),
          ...(canRollback
            ? { rollback: async (input) => finishWrite(await rollback({ environmentId, input })) }
            : {}),
        }
      : undefined;
  return (
    <RolesSettingsContent
      environmentLabel={props.environmentLabel}
      requestedScope={props.requestedScope}
      hash={props.hash}
      data={data}
      error={query.error}
      denied={denied}
      canValidateDraft={canValidateDraft}
      isQueryPending={query.isPending}
      onRefresh={query.refresh}
      {...(writes ? { writes } : {})}
      onValidateDraft={async (input) => {
        const response = await validateDraft({ environmentId: props.environmentId, input });
        return response._tag === "Success" ? response.value : null;
      }}
      selectScope={props.selectScope}
      selectAnchor={props.selectAnchor}
    />
  );
}
