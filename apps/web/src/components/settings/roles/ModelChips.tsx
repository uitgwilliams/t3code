import type { RoleRoutingScope, RoleRoutingView } from "@t3tools/contracts/roleRouting";
import type { RoleAvailabilityBadge, rolesForScope } from "@t3tools/client-runtime/state/server";
import { useGT } from "gt-react";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { formatModelDisplayName } from "./rolesRedesign.logic";
import type { CoreRoleId, ScopeRuleTarget } from "./types";

type ProviderTone = "claude" | "codex" | "gemini" | "opencode" | "default";

const PROVIDER_DOT_CLASS: Record<ProviderTone, string> = {
  claude: "bg-[#d97757]",
  codex: "bg-[#5fb3a1]",
  gemini: "bg-[#7c9cff]",
  opencode: "bg-[#c9a0ff]",
  default: "bg-muted-foreground",
};

function providerTone(provider: string): ProviderTone {
  if (provider === "claude") return "claude";
  if (provider === "codex") return "codex";
  if (provider === "gemini") return "gemini";
  if (provider === "opencode" || provider === "opencode-go") return "opencode";
  return "default";
}

function ModelChip({
  provider,
  name,
  effort,
}: {
  readonly provider: string;
  readonly name: string;
  readonly effort?: string | null | undefined;
}) {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs text-foreground">
      <span
        aria-hidden="true"
        className={cn("size-2 shrink-0 rounded-full", PROVIDER_DOT_CLASS[providerTone(provider)])}
      />
      <span className="truncate font-medium">{name}</span>
      {effort ? <span className="shrink-0 text-muted-foreground">{`· ${effort}`}</span> : null}
    </span>
  );
}

export function ModelChain({
  items,
}: {
  readonly items: readonly {
    readonly key: string;
    readonly provider: string;
    readonly name: string;
    readonly effort?: string | null | undefined;
  }[];
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {items.map((item, index) => (
        <span key={item.key} className="inline-flex max-w-full items-center gap-1.5">
          {index > 0 ? (
            <span aria-hidden="true" className="text-xs text-muted-foreground">
              →
            </span>
          ) : null}
          <ModelChip provider={item.provider} name={item.name} effort={item.effort} />
        </span>
      ))}
    </div>
  );
}

export function AvailabilityBadge({ badge }: { readonly badge: RoleAvailabilityBadge }) {
  const variant =
    badge.status === "available"
      ? "success"
      : badge.status === "unavailable"
        ? "error"
        : "secondary";
  return <Badge variant={variant}>{badge.summary}</Badge>;
}

export function Lines({ values }: { readonly values: readonly string[] }) {
  return (
    <ul className="space-y-1 text-sm text-muted-foreground">
      {[...new Set(values)].map((value) => (
        <li className="break-words" key={value}>
          {value}
        </li>
      ))}
    </ul>
  );
}

export function targetChipProps(target: ScopeRuleTarget, index: number) {
  const name = formatModelDisplayName(target.provider, target.model, target.tier);
  const effort =
    target.variant != null
      ? target.variant
      : target.effort
        ? target.effort.min === target.effort.max
          ? target.effort.default
          : `${target.effort.default} (${target.effort.min}–${target.effort.max})`
        : null;
  return {
    key: `${target.provider}:${name}:${index}`,
    provider: target.provider,
    name,
    effort,
  };
}

function catalogModelName(
  catalog: RoleRoutingView["catalog"],
  provider: "claude" | "codex" | "gemini",
  tier: "mid" | "main" | "frontier" | "neon",
  fallback: string,
): string {
  const model = catalog?.find((entry) => entry.provider === provider && entry.tier === tier)?.model;
  return model ? formatModelDisplayName(provider, model) : fallback;
}

function WorkerClassTable({ catalog }: { readonly catalog: RoleRoutingView["catalog"] }) {
  const gt = useGT();
  const claudeMid = catalogModelName(catalog, "claude", "mid", "Claude mid");
  const claudeMain = catalogModelName(catalog, "claude", "main", "Claude main");
  const codexMid = catalogModelName(catalog, "codex", "mid", "Codex mid");
  const codexMain = catalogModelName(catalog, "codex", "main", "Codex main");
  const neon = catalogModelName(catalog, "gemini", "neon", "Gemini 4 Neon");

  const rows = [
    {
      label: gt`Standard`,
      claude: { provider: "claude", name: claudeMid, effort: "medium" },
      codex: { provider: "codex", name: codexMain, effort: "medium" },
      gemini: { provider: "gemini", name: neon, effort: "high" },
    },
    {
      label: gt`Routine`,
      claude: { provider: "claude", name: claudeMid, effort: "medium" },
      codex: { provider: "codex", name: codexMid, effort: "medium" },
      gemini: { provider: "gemini", name: neon, effort: "medium" },
    },
    {
      label: gt`Hard`,
      claude: { provider: "claude", name: claudeMain, effort: "medium" },
      codex: { provider: "codex", name: codexMain, effort: "high" },
      gemini: { provider: "gemini", name: neon, effort: "xhigh" },
    },
  ] as const;

  return (
    <div className="space-y-2">
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              <th className="py-1.5 pr-3">{gt`Class`}</th>
              <th className="px-2 py-1.5">Claude</th>
              <th className="px-2 py-1.5">Codex</th>
              {/* oxlint-disable-next-line t3code/no-untranslated-copy -- model family name stays English */}
              <th className="py-1.5 pl-2">Neon</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label} className="border-t border-border/70">
                <td className="whitespace-nowrap py-2 pr-3 font-semibold text-foreground">
                  {row.label}
                </td>
                <td className="px-2 py-2">
                  <ModelChip {...row.claude} />
                </td>
                <td className="px-2 py-2">
                  <ModelChip {...row.codex} />
                </td>
                <td className="py-2 pl-2">
                  <ModelChip {...row.gemini} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="space-y-2 sm:hidden">
        {rows.map((row) => (
          <div key={row.label} className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{row.label}</p>
            <div className="flex flex-wrap gap-1.5">
              <ModelChip {...row.claude} />
              <ModelChip {...row.codex} />
              <ModelChip {...row.gemini} />
            </div>
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        {gt`Candidates per class, not a fallback order (the router compares weekly room). Mechanical uses the legacy ladder.`}
      </p>
    </div>
  );
}

export function RoleSummaryBody({
  scope,
  role,
  catalog,
}: {
  readonly scope: RoleRoutingScope;
  readonly role: ReturnType<typeof rolesForScope>[number];
  readonly catalog: RoleRoutingView["catalog"];
}) {
  const gt = useGT();
  const rule = scope.rules[role.id as CoreRoleId];
  const strategy = rule && "strategy" in rule ? rule.strategy : undefined;

  if (role.id === "escalation") {
    const storedTargets = rule && !("strategy" in rule) ? rule : null;
    return (
      <div className="space-y-2.5">
        <div className="space-y-1">
          <p className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            {strategy === "ranked"
              ? gt`Pre-cap canary, all builders`
              : gt`Pre-cap canary and at cap, all builders`}
          </p>
          <ModelChain
            items={[
              { key: "esc-1", provider: "codex", name: "Codex frontier", effort: "high" },
              { key: "esc-2", provider: "codex", name: "Codex main", effort: "xhigh" },
            ]}
          />
        </div>
        {strategy === "ranked" ? (
          <p className="text-xs text-muted-foreground">
            {gt`At cap: Claude builds use Claude, Codex builds use Codex, and Neon builds use Codex main@high → frontier@high.`}
          </p>
        ) : null}
        {storedTargets && storedTargets.length > 0 ? (
          <div className="space-y-1.5 border-t border-border/60 pt-2">
            <p className="text-xs text-muted-foreground">
              {gt`The escalation runtime ignores the stored target list.`}
            </p>
            <ModelChain items={storedTargets.map(targetChipProps)} />
          </div>
        ) : null}
      </div>
    );
  }

  if (rule && !("strategy" in rule)) {
    return <ModelChain items={rule.map(targetChipProps)} />;
  }

  if (role.id === "orchestrator" && strategy === "role-table") {
    const frontier = catalogModelName(catalog, "claude", "frontier", "Claude frontier");
    const main = catalogModelName(catalog, "claude", "main", "Claude main");
    const neon = catalogModelName(catalog, "gemini", "neon", "Gemini 4 Neon");
    return (
      <div className="space-y-2.5">
        <div className="space-y-1">
          <p className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            {gt`Desk order`}
          </p>
          <ModelChain
            items={[
              { key: "desk-1", provider: "claude", name: frontier, effort: "medium" },
              { key: "desk-2", provider: "claude", name: main, effort: "medium" },
              { key: "desk-3", provider: "gemini", name: neon, effort: "high" },
            ]}
          />
        </div>
        <div className="space-y-1">
          <p className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            {gt`Project lead order`}
          </p>
          <ModelChain
            items={[
              { key: "pm-1", provider: "claude", name: main, effort: "medium" },
              { key: "pm-2", provider: "gemini", name: neon, effort: "medium" },
            ]}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          {gt`One role table, the same in every scope. General threads compare weekly room across Claude, Gemini, and Codex.`}
        </p>
      </div>
    );
  }

  if (role.id === "worker" && strategy === "role-table") {
    return <WorkerClassTable catalog={catalog} />;
  }

  if (role.id === "reviewer" && strategy === "author-keyed") {
    return (
      <div className="space-y-1 text-sm">
        <p className="text-foreground">{gt`Strongest reviewer that authored no round.`}</p>
        <p className="text-xs text-muted-foreground">
          {gt`All three providers authored: hold and ask by question card.`}
        </p>
      </div>
    );
  }

  if (role.id === "alternate_reviewer" && strategy === "author-keyed") {
    return (
      <p className="text-sm text-foreground">
        {gt`Independent fallback, chosen by who authored the change.`}
      </p>
    );
  }

  return <Lines values={role.summary} />;
}
