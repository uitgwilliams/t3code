import type { RoleRoutingRole, RoleRoutingView } from "@t3tools/contracts/roleRouting";
import {
  isOpenCodeRoutingRole,
  ladderNote,
  providerAvailabilityBadges,
  providersOffNote,
  roleEligibleOptions,
  roleLadders,
  rolesCatalog,
  type RoleOptionPresentation,
  type rolesForScope,
} from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { AvailabilityBadge, Lines } from "./ModelChips";
import { resolveOptionsStatus } from "./rolesRedesign.logic";
import { strategyLabel, type CoreRoleId } from "./types";

export function ReferenceLadders({
  data,
  role,
}: {
  readonly data: RoleRoutingView;
  readonly role?: CoreRoleId;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Lines
      values={[
        m(ladderNote),
        ...(data.ladders === null
          ? [gt`Generic class ladders unavailable.`]
          : roleLadders(data, role)),
      ]}
    />
  );
}

export function CatalogDetails({
  data,
  role,
}: {
  readonly data: RoleRoutingView;
  readonly role?: CoreRoleId;
}) {
  const gt = useGT();
  const m = useMessages();
  const availability = providerAvailabilityBadges(data, m);
  return (
    <div className="space-y-2">
      {availability ? (
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">
            {gt`Cached availability (read-only)`}
          </p>
          <ul className="flex flex-wrap gap-2">
            {availability.map((item) => (
              <li key={item.provider} className="flex items-center gap-1.5 text-xs">
                <span className="font-medium text-foreground">{item.providerLabel}</span>
                <AvailabilityBadge badge={item.badge} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <Lines
        values={[
          ...(availability === null
            ? [gt`Availability: Unknown (no non-mutating quota or eligibility read).`]
            : []),
          ...(data.catalog === null ? [gt`Model catalog unavailable.`] : []),
          ...rolesCatalog(data, m, role),
          data.providerSwitches === null
            ? gt`Configured provider switches unavailable.`
            : data.providerSwitches.length === 0
              ? gt`No providers configured off.`
              : gt`Configured off: ${{ providers: data.providerSwitches.join(", ") }}`,
          m(providersOffNote),
        ]}
      />
    </div>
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
    <div className="space-y-1.5">
      <h5 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h5>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <ul className="space-y-1.5">
          {items.map((item) => (
            <li
              key={item.key}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-1.5 text-sm"
            >
              <div className="min-w-0">
                <p className="break-words font-medium text-foreground">{item.primary}</p>
                <p className="break-words text-xs text-muted-foreground">{item.detail}</p>
              </div>
              <AvailabilityBadge badge={item.availability} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function EligibleOptionsDetails({
  data,
  scopeId,
  roleId,
  isQueryPending = false,
}: {
  readonly data: RoleRoutingView;
  readonly scopeId: string;
  readonly roleId: RoleRoutingRole;
  readonly isQueryPending?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const status = resolveOptionsStatus({
    options: data.options,
    scopeId,
    roleId,
    isQueryPending,
  });
  if (status === "unavailable") {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`Eligible options unavailable on this router version.`}
      </p>
    );
  }
  if (status === "loading") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {gt`Updating eligible options for this scope…`}
      </p>
    );
  }
  if (status === "scope-unavailable") {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`Eligible options are unavailable for this scope.`}
      </p>
    );
  }
  if (status === "missing-role" || !data.options) {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`No eligible options reported for this role.`}
      </p>
    );
  }
  const eligible = roleEligibleOptions(data.options, roleId, m);
  if (!eligible) {
    return (
      <p className="text-sm text-muted-foreground">
        {gt`No eligible options reported for this role.`}
      </p>
    );
  }
  return (
    <div className="space-y-3">
      {eligible.strategies.length > 0 ? (
        <div className="space-y-1">
          <h5 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`Strategies`}
          </h5>
          <ul className="space-y-1 text-sm text-muted-foreground">
            {eligible.strategies.map((strategy) => (
              <li key={strategy.id} className="break-words">
                <span className="font-medium text-foreground">{strategyLabel(strategy.id, m)}</span>
                {strategy.requirement ? `: ${strategy.requirement}` : ""}
              </li>
            ))}
          </ul>
        </div>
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
    </div>
  );
}

export function RoleCardDisclosure({
  data,
  scopeId,
  role,
  isQueryPending = false,
  defaultOpen = false,
}: {
  readonly data: RoleRoutingView;
  readonly scopeId: string;
  readonly role: ReturnType<typeof rolesForScope>[number];
  readonly isQueryPending?: boolean;
  readonly defaultOpen?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(defaultOpen);
  const [seenDefaultOpen, setSeenDefaultOpen] = useState(defaultOpen);
  if (seenDefaultOpen !== defaultOpen) {
    setSeenDefaultOpen(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  return (
    <div className="mt-2.5 border-t border-border/60 pt-2 text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 text-left text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring md:min-h-0"
      >
        <span>{gt`Conditional routes, eligible models and ladders`}</span>
        <span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      {open ? (
        <div className="mt-3 space-y-4">
          <section className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {gt`Conditional runtime routes`}
            </h4>
            <Lines values={role.conditional} />
          </section>
          <section className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {gt`Eligible options`}
            </h4>
            <EligibleOptionsDetails
              data={data}
              scopeId={scopeId}
              roleId={role.id}
              isQueryPending={isQueryPending}
            />
          </section>
          <section className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {gt`Generic class ladders`}
            </h4>
            <ReferenceLadders data={data} role={role.id} />
          </section>
          <section className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {gt`Model catalog and provider switches`}
            </h4>
            <CatalogDetails data={data} role={role.id} />
          </section>
          <section className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {gt`Static routing rules`}
            </h4>
            <Lines values={role.staticRules} />
          </section>
        </div>
      ) : null}
    </div>
  );
}
