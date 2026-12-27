import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  RoleRoutingScopeId,
  type RoleRoutingRole,
  type RoleRoutingScope,
  type RoleRoutingValidateDraftResult,
  type RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  activeRouterGaps,
  buildValidateDraftInput,
  draftTargetFromOption,
  formatStrategyRequirement,
  formatValidationError,
  initialRoleDraft,
  isOpenCodeRoutingRole,
  ladderNote,
  openCodeJobs,
  providerAvailabilityBadges,
  providersOffNote,
  resolveRoleRoutingCache,
  roleEligibleOptions,
  roleLadders,
  roleOptionKey,
  rolesCatalog,
  rolesForScope,
  rolesHistory,
  rolesSelection,
  rolesTiming,
  scopeLabel,
  scopeSources,
  type CachedRoleRoutingView,
  type RoleAvailabilityBadge,
  type RoleDraftState,
  type RoleOptionPresentation,
} from "@t3tools/client-runtime/state/server";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { roleValidationKey, syncRoleDraft } from "./roleDraftState";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

const isValidScopeId = Schema.is(RoleRoutingScopeId);

type Props = StaticScreenProps<
  | {
      readonly env?: string;
      readonly scope?: string;
      readonly role?: string;
      readonly history?: boolean | "1";
    }
  | undefined
>;

function Lines({ values }: { readonly values: readonly string[] }) {
  return (
    <View className="gap-1">
      {[...new Set(values)].map((value) => (
        <Text key={value} className="text-sm text-foreground-muted">
          {value}
        </Text>
      ))}
    </View>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <SettingsSection title={title}>
      <View className="gap-3 p-4">{children}</View>
    </SettingsSection>
  );
}

function Control({
  label,
  action,
  selected,
  disabled,
}: {
  label: string;
  action: () => void;
  selected?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      onPress={disabled ? undefined : action}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ selected: selected === true, disabled: disabled === true }}
      className={
        disabled
          ? "min-h-11 min-w-11 justify-center rounded-xl border border-border px-3 opacity-50"
          : "min-h-11 min-w-11 justify-center rounded-xl border border-border px-3 active:opacity-70"
      }
    >
      <Text className={selected ? "font-semibold text-foreground" : "text-foreground-muted"}>
        {label}
      </Text>
    </Pressable>
  );
}

function AvailabilityBadge({ badge }: { readonly badge: RoleAvailabilityBadge }) {
  return (
    <View
      className={
        badge.status === "available"
          ? "self-start rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5"
          : badge.status === "unavailable"
            ? "self-start rounded-full border border-destructive/40 bg-destructive/10 px-2.5 py-0.5"
            : "self-start rounded-full border border-border px-2.5 py-0.5"
      }
    >
      <Text
        className={
          badge.status === "unavailable"
            ? "text-xs font-medium text-destructive"
            : "text-xs font-medium text-foreground"
        }
      >
        {badge.summary}
      </Text>
    </View>
  );
}

function OptionGroup({
  title,
  items,
  emptyText,
}: {
  readonly title: string;
  readonly items: readonly RoleOptionPresentation[];
  readonly emptyText: string;
}) {
  return (
    <View className="gap-2">
      <Text className="text-xs font-semibold uppercase text-foreground-muted">{title}</Text>
      {items.length === 0 ? (
        <Text className="text-sm text-foreground-muted">{emptyText}</Text>
      ) : (
        items.map((item) => (
          <View key={item.key} className="gap-1 rounded-xl border border-border p-3">
            <Text className="text-sm font-semibold text-foreground">{item.primary}</Text>
            <Text className="text-xs text-foreground-muted">{item.detail}</Text>
            <AvailabilityBadge badge={item.availability} />
          </View>
        ))
      )}
    </View>
  );
}

function EligibleOptionsDetails({
  data,
  scopeId,
  roleId,
}: {
  readonly data: RoleRoutingView;
  readonly scopeId: string;
  readonly roleId: RoleRoutingRole;
}) {
  const gt = useGT();
  const m = useMessages();
  if (data.options === null) {
    return <Lines values={[gt`Eligible options unavailable on this router version.`]} />;
  }
  if (data.options.scope !== scopeId) {
    return <Lines values={[gt`Updating eligible options for this scope…`]} />;
  }
  const eligible = roleEligibleOptions(data.options, roleId, m);
  if (!eligible) {
    return <Lines values={[gt`No eligible options reported for this role.`]} />;
  }
  return (
    <View className="gap-3">
      {eligible.strategies.length > 0 ? (
        <View className="gap-1">
          <Text className="text-xs font-semibold uppercase text-foreground-muted">
            {gt`Strategies`}
          </Text>
          <Lines
            values={eligible.strategies.map((strategy) =>
              strategy.requirement ? `${strategy.id}: ${strategy.requirement}` : strategy.id,
            )}
          />
        </View>
      ) : null}
      {!isOpenCodeRoutingRole(roleId) ? (
        <OptionGroup
          title={gt`Auto-adopt (@tier)`}
          items={eligible.tierTargets}
          emptyText={gt`No symbolic tier targets available in the current catalog.`}
        />
      ) : null}
      <OptionGroup
        title={gt`Pinned models`}
        items={eligible.pinnedTargets}
        emptyText={gt`No pinned model targets available in the current catalog.`}
      />
    </View>
  );
}

function EligibleOptionsCard({
  data,
  scopeId,
  roleId,
}: {
  readonly data: RoleRoutingView;
  readonly scopeId: string;
  readonly roleId: RoleRoutingRole;
}) {
  const gt = useGT();
  return (
    <Card title={gt`Eligible options`}>
      <EligibleOptionsDetails data={data} scopeId={scopeId} roleId={roleId} />
    </Card>
  );
}

type DraftValidationView =
  | { readonly status: "idle" }
  | { readonly status: "checking" }
  | { readonly status: "failed" }
  | { readonly status: "done"; readonly result: RoleRoutingValidateDraftResult };

function ReadOnlyDraftValidatorCard({
  environmentId,
  scope,
  data,
  roleId,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: RoleRoutingScope;
  readonly data: RoleRoutingView;
  readonly roleId: RoleRoutingRole;
}) {
  const gt = useGT();
  const m = useMessages();
  const canValidate = useAtomValue(
    serverEnvironment.validateRolesDraft.permissionAtom(environmentId),
  );
  const validateDraft = useAtomCommand(serverEnvironment.validateRolesDraft, {
    reportFailure: false,
  });
  const roleOptions = data.options?.scope === scope.id ? data.options.roles[roleId] : undefined;
  const openCode = isOpenCodeRoutingRole(roleId);
  const validationKey = roleValidationKey(scope, roleId);
  const [saved, setSaved] = useState(() => syncRoleDraft(null, scope, roleId, roleOptions));
  const [validation, setValidation] = useState<{
    readonly key: string;
    readonly state: DraftValidationView;
  }>({ key: validationKey, state: { status: "idle" } });

  const synced = syncRoleDraft(saved, scope, roleId, roleOptions);
  if (synced !== saved) {
    setSaved(synced);
    setValidation({ key: validationKey, state: { status: "idle" } });
  }
  const draft = synced.draft;
  const validationState: DraftValidationView =
    validation.key === validationKey ? validation.state : { status: "idle" };

  if (data.options === null || data.options.scope !== scope.id || !roleOptions) {
    return null;
  }
  const eligible = roleEligibleOptions(data.options, roleId, m);
  if (!eligible) return null;

  const optionByKey = new Map(roleOptions.targets.map((target) => [roleOptionKey(target), target]));

  const updateDraft = (next: RoleDraftState, edited = true) => {
    setSaved({ ...synced, draft: next, edited });
    setValidation({ key: validationKey, state: { status: "idle" } });
  };

  const runValidate = async () => {
    const pending = { key: validationKey, state: { status: "checking" } } as const;
    setValidation(pending);
    const input = buildValidateDraftInput(scope, roleId, draft);
    const response = await validateDraft({ environmentId, input });
    const next: DraftValidationView =
      response._tag === "Success"
        ? { status: "done", result: response.value }
        : { status: "failed" };
    setValidation((prev) => (prev === pending ? { key: pending.key, state: next } : prev));
  };

  const strategyChoices = roleOptions.strategies;
  const selectedStrategyRequirement =
    draft.mode === "strategy"
      ? formatStrategyRequirement(
          draft.strategy,
          roleOptions.strategyRequirements?.[
            draft.strategy as keyof typeof roleOptions.strategyRequirements
          ],
          m,
        )
      : undefined;

  return (
    <Card title={gt`Draft validation (read-only)`}>
      <Text className="text-xs text-foreground-muted">
        {gt`Check a candidate rule against the live router without saving changes.`}
      </Text>
      {strategyChoices.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          <Control
            label={gt`Strategy`}
            selected={draft.mode === "strategy"}
            action={() =>
              updateDraft({
                mode: "strategy",
                strategy: draft.mode === "strategy" ? draft.strategy : strategyChoices[0]!,
              })
            }
          />
          <Control
            label={gt`Ordered targets (1–4)`}
            selected={draft.mode === "targets"}
            action={() =>
              updateDraft({
                mode: "targets",
                targets:
                  draft.mode === "targets"
                    ? draft.targets
                    : roleOptions.targets[0]
                      ? [draftTargetFromOption(roleOptions.targets[0], openCode)]
                      : [],
              })
            }
          />
        </View>
      ) : null}

      {draft.mode === "strategy" ? (
        <View className="gap-2">
          <View className="flex-row flex-wrap gap-2">
            {strategyChoices.map((name) => (
              <Control
                key={name}
                label={name}
                selected={draft.strategy === name}
                action={() => updateDraft({ mode: "strategy", strategy: name })}
              />
            ))}
          </View>
          {selectedStrategyRequirement ? (
            <Text className="text-xs text-foreground-muted">{selectedStrategyRequirement}</Text>
          ) : null}
        </View>
      ) : (
        <View className="gap-3">
          {draft.targets.length === 0 ? (
            <Text className="text-xs text-foreground-muted">
              {gt`No targets selected. Add a target or validate to see the router error.`}
            </Text>
          ) : null}
          {draft.targets.map((target, index) => {
            const key = roleOptionKey(target);
            const matchedOption = optionByKey.get(key);
            const offered = matchedOption?.offeredEfforts ?? null;
            return (
              <View key={target.id} className="gap-2 rounded-xl border border-border p-3">
                <Text className="text-xs font-semibold text-foreground-muted">
                  {gt`Target #${{ number: index + 1 }}`}: {target.provider} · {target.model}
                </Text>
                <View className="flex-row flex-wrap gap-2">
                  <Control
                    label={gt`Up`}
                    disabled={index === 0}
                    action={() => {
                      const next = [...draft.targets];
                      const [moved] = next.splice(index, 1);
                      if (moved) next.splice(index - 1, 0, moved);
                      updateDraft({ mode: "targets", targets: next });
                    }}
                  />
                  <Control
                    label={gt`Down`}
                    disabled={index === draft.targets.length - 1}
                    action={() => {
                      const next = [...draft.targets];
                      const [moved] = next.splice(index, 1);
                      if (moved) next.splice(index + 1, 0, moved);
                      updateDraft({ mode: "targets", targets: next });
                    }}
                  />
                  <Control
                    label={gt`Remove`}
                    action={() =>
                      updateDraft({
                        mode: "targets",
                        targets: draft.targets.filter((_, itemIndex) => itemIndex !== index),
                      })
                    }
                  />
                </View>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerClassName="gap-2"
                >
                  {[...eligible.tierTargets, ...eligible.pinnedTargets].map((item) => (
                    <Control
                      key={item.key}
                      label={item.primary}
                      selected={item.key === key}
                      action={() => {
                        const next = draft.targets.map((entry, itemIndex) =>
                          itemIndex === index
                            ? draftTargetFromOption(item.target, openCode)
                            : entry,
                        );
                        updateDraft({ mode: "targets", targets: next });
                      }}
                    />
                  ))}
                </ScrollView>
                {offered === null ? (
                  <Text className="text-xs text-foreground-muted">{gt`Effort: null`}</Text>
                ) : openCode ? (
                  <View className="flex-row flex-wrap gap-2">
                    {offered.map((variant) => (
                      <Control
                        key={variant}
                        label={variant}
                        selected={target.variant === variant}
                        action={() => {
                          const next = draft.targets.map((entry, itemIndex) =>
                            itemIndex === index ? { ...entry, variant } : entry,
                          );
                          updateDraft({ mode: "targets", targets: next });
                        }}
                      />
                    ))}
                  </View>
                ) : offered.length > 0 && target.effort !== null ? (
                  <View className="gap-2">
                    {(["min", "default", "max"] as const).map((bound) => (
                      <View key={bound} className="gap-1">
                        <Text className="text-xs text-foreground-muted">
                          {bound === "min"
                            ? gt`Min effort`
                            : bound === "default"
                              ? gt`Default effort`
                              : gt`Max effort`}
                        </Text>
                        <View className="flex-row flex-wrap gap-2">
                          {offered.map((level) => (
                            <Control
                              key={level}
                              label={level}
                              selected={target.effort?.[bound] === level}
                              action={() => {
                                const next = draft.targets.map((entry, itemIndex) =>
                                  itemIndex === index && entry.effort !== null
                                    ? { ...entry, effort: { ...entry.effort, [bound]: level } }
                                    : entry,
                                );
                                updateDraft({ mode: "targets", targets: next });
                              }}
                            />
                          ))}
                        </View>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            );
          })}
          <Control
            label={gt`Add fallback target`}
            disabled={draft.targets.length >= 4 || roleOptions.targets.length === 0}
            action={() => {
              const first = roleOptions.targets[0];
              if (!first) return;
              updateDraft({
                mode: "targets",
                targets: [...draft.targets, draftTargetFromOption(first, openCode)],
              });
            }}
          />
        </View>
      )}

      <View className="flex-row flex-wrap gap-2">
        <Control
          label={validationState.status === "checking" ? gt`Validating…` : gt`Validate draft`}
          disabled={!canValidate || validationState.status === "checking"}
          action={() => void runValidate()}
        />
        <Control
          label={gt`Reset draft`}
          action={() => updateDraft(initialRoleDraft(scope, roleId, roleOptions), false)}
        />
      </View>

      {validationState.status === "failed" ? (
        <Text className="text-sm text-destructive">
          {gt`Could not validate draft on this environment.`}
        </Text>
      ) : validationState.status === "done" ? (
        validationState.result.status === "valid" ? (
          <Text className="text-sm font-medium text-foreground">
            {gt`Draft is valid for this scope.`}
          </Text>
        ) : validationState.result.status === "invalid" ? (
          <View className="gap-1">
            {validationState.result.errors.map((error) => (
              <Text key={`${error.code}:${error.detail}`} className="text-sm text-destructive">
                {formatValidationError(error, m)}
              </Text>
            ))}
          </View>
        ) : (
          <Text className="text-sm text-foreground-muted">
            {validationState.result.reason === "router-gap-draft-validation"
              ? gt`Draft validation is unavailable on this router version.`
              : gt`The router did not return a valid draft validation response.`}
          </Text>
        )
      ) : null}
    </Card>
  );
}

function Disclosure({ title, values }: { title: string; values: readonly string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <View className="gap-2">
      <Pressable
        className="min-h-11 justify-center"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
      >
        <Text className="font-semibold text-foreground">{title}</Text>
      </Pressable>
      {open ? <Lines values={values} /> : null}
    </View>
  );
}

export function SettingsRolesRouteScreen({ route }: Props) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const params = route.params;
  const supported = availableTargets.filter(
    (entry) => entry.serverConfig.environment.capabilities.roleRouting?.read === true,
  );
  const environment =
    params?.env === undefined
      ? supported.find((entry) =>
          selectedTargets.some((selected) => selected.environmentId === entry.environmentId),
        )
      : supported.find((entry) => entry.environmentId === params.env);
  const denied = useEnvironmentScopeDenied(
    environment?.environmentId ?? null,
    AuthOrchestrationReadScope,
  );
  const [scopeChoice, setScope] = useState<string>();
  const requestedScope = scopeChoice ?? params?.scope;
  const queryScope = requestedScope && isValidScopeId(requestedScope) ? requestedScope : undefined;
  const query = useEnvironmentQuery(
    environment && !denied
      ? serverEnvironment.roles({
          environmentId: environment.environmentId,
          input: queryScope ? { scope: queryScope } : {},
        })
      : null,
  );
  const [cached, setCached] = useState<CachedRoleRoutingView<EnvironmentId> | null>(null);
  const { nextCache, visibleData: data } = resolveRoleRoutingCache(cached, {
    environmentId: environment?.environmentId ?? null,
    denied,
    data: query.data,
    error: query.error,
  });
  if (nextCache !== cached) {
    setCached(nextCache);
  }
  const selection = data && rolesSelection(data, requestedScope, params?.role);
  const scope = selection && selection.scope;
  const roles = scope ? rolesForScope(scope, data?.catalog ?? null, m) : [];
  const role = roles.find((item) => item.id === selection?.role);
  const jobs = scope ? openCodeJobs(scope, m, data?.options ?? null) : [];
  const showHistory = params?.history === true || params?.history === "1";
  const availability = data ? providerAvailabilityBadges(data, m) : null;
  const push = (details: { role?: string; history?: boolean }) =>
    navigation.dispatch(
      StackActions.push("SettingsRoles", {
        env: environment?.environmentId,
        scope: requestedScope,
        ...details,
      }),
    );
  return (
    <SettingsScreen title={showHistory ? gt`Config History` : (role?.label ?? gt`Roles`)}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 py-4"
      >
        {!environment ? (
          <Lines
            values={[
              gt`Roles inspection is unavailable for this environment. Choose a connected environment that supports Roles.`,
            ]}
          />
        ) : !data ? (
          <Lines
            values={[
              query.error || denied
                ? gt`Could not read Roles from this environment.`
                : gt`Loading Roles…`,
            ]}
          />
        ) : (
          <>
            <Lines values={[environment.environmentId]} />
            {selection?.scopeFallback ? (
              <Lines values={[gt`This scope is unavailable. Showing General.`]} />
            ) : null}
            {selection?.roleFallback ? (
              <Lines values={[gt`This role is unavailable. Showing the Roles overview.`]} />
            ) : null}
            {data.snapshot.status === "available" && scope ? (
              <>
                {!role && !showHistory ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerClassName="gap-2"
                  >
                    {selection?.scopes.map((item) => (
                      <Control
                        key={item.id}
                        label={scopeLabel(item, m)}
                        selected={scope.id === item.id}
                        action={() => setScope(item.id)}
                      />
                    ))}
                  </ScrollView>
                ) : null}
                <Card title={scopeLabel(scope, m)}>
                  <Lines
                    values={[
                      m(scopeSources[scope.source]),
                      scope.preset,
                      gt`Revision ${{ revision: data.snapshot.revision }} · Live scope hash ${{ hash: scope.hashPrefix }}`,
                      data.snapshot.desk
                        ? gt`Desk resolves from ${{ scope: data.snapshot.desk.scope }} · Live scope hash ${{ hash: data.snapshot.desk.hashPrefix }}`
                        : gt`Desk resolution unavailable.`,
                      ...(scope.inheritsCoordinator
                        ? [gt`Inherits the Projects coordinator cutover.`]
                        : []),
                      ...(data.snapshot.invalid
                        ? [
                            gt`Invalid roles config. Defaults are active and the Neon reserve remains armed.`,
                          ]
                        : data.snapshot.handEdited
                          ? [
                              gt`Roles config differs from its audit history. With current and a Claude-first orchestrator, the Neon reserve is released.`,
                            ]
                          : []),
                    ]}
                  />
                </Card>
              </>
            ) : null}
            {showHistory ? (
              <Card title={gt`Config History`}>
                {data.history === null || data.history.length === 0 ? (
                  <Lines
                    values={[
                      data.history === null
                        ? gt`Config history unavailable.`
                        : gt`No config history yet.`,
                    ]}
                  />
                ) : (
                  rolesHistory(data.history, m).map((entry) => (
                    <View className="gap-1" key={entry.id}>
                      <Text className="font-semibold text-foreground">{entry.operation}</Text>
                      <Lines values={[entry.metadata, entry.detail]} />
                    </View>
                  ))
                )}
              </Card>
            ) : (
              <>
                {!role ? (
                  <Control label={gt`Config History`} action={() => push({ history: true })} />
                ) : null}
                {data.snapshot.status === "unavailable" ? (
                  <Card title={gt`Roles snapshot unavailable`}>
                    <Lines
                      values={[
                        data.snapshot.reason === "router-gap-pure-read-only-show"
                          ? gt`Router Gap #1: pure read-only show required.`
                          : gt`The router did not return a valid read-only snapshot.`,
                      ]}
                    />
                  </Card>
                ) : role && scope ? (
                  <>
                    <Card title={gt`Configured targets`}>
                      <Lines
                        values={[
                          ...role.configured,
                          gt`Effort resolution is context-dependent at pick time.`,
                        ]}
                      />
                    </Card>
                    <EligibleOptionsCard data={data} scopeId={scope.id} roleId={role.id} />
                    <ReadOnlyDraftValidatorCard
                      environmentId={environment.environmentId}
                      scope={scope}
                      data={data}
                      roleId={role.id}
                    />
                    <Card title={gt`Conditional runtime routes`}>
                      <Lines values={role.conditional} />
                    </Card>
                    <Card title={gt`Static routing rules`}>
                      <Lines values={role.staticRules} />
                    </Card>
                  </>
                ) : (
                  <>
                    {roles.map((item) => (
                      <Card key={item.id} title={item.label}>
                        <Lines values={item.summary} />
                        <Control label={gt`Inspect role`} action={() => push({ role: item.id })} />
                      </Card>
                    ))}
                    {jobs.length > 0 && scope ? (
                      <Card title={gt`OpenCode job roles`}>
                        {scope.source === "inherited-project" &&
                        jobs.some((job) => job.targets.length > 0) ? (
                          <Lines values={[gt`Inherited from Projects`]} />
                        ) : null}
                        {jobs.map((job) => (
                          <View key={job.id} className="gap-2">
                            <Text className="font-semibold text-foreground">{job.id}</Text>
                            {job.targets.length > 0 ? <Lines values={job.targets} /> : null}
                            {data.options ? (
                              <EligibleOptionsDetails
                                data={data}
                                scopeId={scope.id}
                                roleId={job.id}
                              />
                            ) : null}
                          </View>
                        ))}
                      </Card>
                    ) : null}
                    <Card title={gt`Escalation ranking snapshot`}>
                      <Lines
                        values={
                          data.rank.status === "verified"
                            ? [
                                gt`Accepted ${{ date: data.rank.acceptedEt }}`,
                                gt`Expires ${{ date: data.rank.expiresEt }}`,
                              ]
                            : [
                                data.rank.status === "absent"
                                  ? gt`No accepted ranking snapshot.`
                                  : gt`Unavailable (no read-only rank CLI).`,
                              ]
                        }
                      />
                    </Card>
                  </>
                )}
                <Card title={gt`Model catalog and provider switches`}>
                  {availability ? (
                    <View className="gap-2">
                      <Text className="text-xs font-semibold text-foreground-muted">
                        {gt`Cached availability (read-only)`}
                      </Text>
                      <View className="gap-1.5">
                        {availability.map((item) => (
                          <View
                            key={item.provider}
                            className="flex-row flex-wrap items-center gap-2"
                          >
                            <Text className="text-xs font-semibold text-foreground">
                              {item.providerLabel}
                            </Text>
                            <AvailabilityBadge badge={item.badge} />
                          </View>
                        ))}
                      </View>
                    </View>
                  ) : null}
                  <Lines
                    values={[
                      ...(availability === null
                        ? [gt`Availability: Unknown (no non-mutating quota or eligibility read).`]
                        : []),
                      ...(data.catalog === null ? [gt`Model catalog unavailable.`] : []),
                      ...rolesCatalog(data, m, role?.id),
                      data.providerSwitches === null
                        ? gt`Configured provider switches unavailable.`
                        : data.providerSwitches.length === 0
                          ? gt`No providers configured off.`
                          : gt`Configured off: ${{ providers: data.providerSwitches.join(", ") }}`,
                      m(providersOffNote),
                    ]}
                  />
                </Card>
                <Card title={gt`Generic class ladders`}>
                  <Lines
                    values={[
                      m(ladderNote),
                      ...(data.ladders === null
                        ? [gt`Generic class ladders unavailable.`]
                        : roleLadders(data, role?.id)),
                    ]}
                  />
                </Card>
                <Disclosure
                  title={gt`When routing rules take effect`}
                  values={rolesTiming.map((text) => m(text))}
                />
                <Disclosure title={gt`Router gaps`} values={activeRouterGaps(data, m)} />
                <Control label={gt`Refresh`} action={query.refresh} />
              </>
            )}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
