import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { useEnvironmentScopeDenied } from "../../state/session";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  ladderNote,
  openCodeJobs,
  providersOffNote,
  roleLadders,
  rolesCatalog,
  rolesForScope,
  rolesHistory,
  rolesSelection,
  rolesTiming,
  routerGaps,
  scopeLabel,
  scopeSources,
} from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

type Props = StaticScreenProps<
  | {
      readonly env?: string;
      readonly scope?: string;
      readonly role?: string;
      readonly history?: boolean;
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
}: {
  label: string;
  action: () => void;
  selected?: boolean;
}) {
  return (
    <Pressable
      onPress={action}
      accessibilityRole="button"
      accessibilityState={{ selected: selected === true }}
      className="min-h-11 min-w-11 justify-center rounded-xl border border-border px-3 active:opacity-70"
    >
      <Text className={selected ? "font-semibold text-foreground" : "text-foreground-muted"}>
        {label}
      </Text>
    </Pressable>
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
  const query = useEnvironmentQuery(
    environment && !denied
      ? serverEnvironment.roles({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  const data = query.data;
  const selection = data && rolesSelection(data, scopeChoice ?? params?.scope, params?.role);
  const scope = selection && selection.scope;
  const roles = scope ? rolesForScope(scope, m) : [];
  const role = roles.find((role) => role.id === selection?.role);
  const jobs = scope ? openCodeJobs(scope, m) : [];
  const push = (details: { role?: string; history?: boolean }) =>
    navigation.dispatch(
      StackActions.push("SettingsRoles", {
        env: environment?.environmentId,
        scope: scopeChoice ?? params?.scope,
        ...details,
      }),
    );
  return (
    <SettingsScreen title={params?.history ? gt`Config History` : (role?.label ?? gt`Roles`)}>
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
                {!role && !params?.history ? (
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
            {params?.history ? (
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
                ) : role ? (
                  <>
                    <Card title={gt`Configured targets`}>
                      <Lines
                        values={[
                          ...role.configured,
                          gt`Effort resolution is context-dependent at pick time.`,
                        ]}
                      />
                    </Card>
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
                        <Lines
                          values={
                            item.id === "escalation" ? item.configured : item.configured.slice(0, 1)
                          }
                        />
                        <Control label={gt`Inspect role`} action={() => push({ role: item.id })} />
                      </Card>
                    ))}
                    {jobs.length ? (
                      <Card title={gt`OpenCode job roles`}>
                        {scope?.source === "inherited-project" ? (
                          <Lines values={[gt`Inherited from Projects`]} />
                        ) : null}
                        {jobs.map((job) => (
                          <View key={job.id}>
                            <Text className="font-semibold text-foreground">{job.id}</Text>
                            <Lines values={job.targets} />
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
                  <Lines
                    values={[
                      gt`Availability: Unknown (no non-mutating quota or eligibility read).`,
                      ...(data.catalog === null ? [gt`Codex and Claude catalog unavailable.`] : []),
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
                <Disclosure title={gt`Router gaps`} values={routerGaps.map((text) => m(text))} />
                <Control label={gt`Refresh`} action={query.refresh} />
              </>
            )}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
