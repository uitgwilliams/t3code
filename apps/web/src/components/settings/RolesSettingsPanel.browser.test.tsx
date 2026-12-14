import {
  type RoleRoutingValidateDraftInput,
  type RoleRoutingValidateDraftResult,
  type RoleRoutingView,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { RolesSettingsContent } from "./RolesSettingsPanel";

const sampleView: RoleRoutingView = {
  snapshot: {
    status: "available",
    revision: 6,
    handEdited: false,
    invalid: false,
    scopes: [
      {
        id: "general",
        source: "general",
        preset: "current",
        hashPrefix: "12345678",
        inheritsCoordinator: false,
        rules: {
          orchestrator: { strategy: "role-table" },
          worker: { strategy: "role-table" },
          reviewer: { strategy: "author-keyed" },
          alternate_reviewer: { strategy: "author-keyed" },
          escalation: { strategy: "legacy-builder-keyed" },
          cu: [{ provider: "codex", model: "@cu", effort: null }],
        },
      },
      {
        id: "project",
        source: "project-default",
        preset: "current",
        hashPrefix: "abcdef01",
        inheritsCoordinator: false,
        rules: {
          orchestrator: { strategy: "role-table" },
          worker: { strategy: "role-table" },
          reviewer: { strategy: "author-keyed" },
          alternate_reviewer: { strategy: "author-keyed" },
          escalation: { strategy: "legacy-builder-keyed" },
          cu: [{ provider: "codex", model: "@cu", effort: null }],
        },
      },
    ],
    desk: { scope: "general", hashPrefix: "12345678" },
  },
  history: [],
  catalog: [
    { provider: "codex", tier: "main", model: "gpt-6.1-sol", source: "live" },
    {
      provider: "gemini",
      tier: "neon",
      model: "gemini-5-neon",
      source: "live",
      efforts: ["low", "medium", "high", "xhigh"],
    },
    {
      provider: "gemini",
      tier: "orchestrator",
      model: "gemini-pro-orchestrator-neon",
      source: "live",
      efforts: null,
    },
  ],
  providerAvailability: [
    { provider: "codex", availability: "available", availabilityNote: null },
    { provider: "claude", availability: "unavailable", availabilityNote: "off-in-routing" },
    { provider: "gemini", availability: "unknown", availabilityNote: "cached-quota-unavailable" },
  ],
  options: {
    scope: "project",
    roles: {
      orchestrator: {
        strategies: ["role-table", "neon-then-codex"],
        strategyRequirements: {
          "neon-then-codex":
            "Requires the existing server coordinator policy and failover authorization.",
        },
        targets: [
          {
            kind: "tier",
            provider: "gemini",
            model: "@orchestrator",
            resolvedModel: "gemini-pro-orchestrator-neon",
            tier: "orchestrator",
            label: "@orchestrator",
            offeredEfforts: null,
            defaultRange: null,
            availability: "unknown",
            availabilityNote: "cached-quota-unavailable",
          },
          {
            kind: "exact",
            provider: "claude",
            model: "claude-opus-5-5",
            resolvedModel: "claude-opus-5-5",
            tier: "main",
            label: "Claude Opus 5.5",
            offeredEfforts: ["low", "medium", "high"],
            defaultRange: { min: "low", default: "medium", max: "high" },
            availability: "unavailable",
            availabilityNote: "off-in-routing",
          },
        ],
      },
      opencode_mechanical: {
        strategies: [],
        targets: [
          {
            kind: "exact",
            provider: "opencode",
            model: "opencode-go/kimi-k3.1-pro",
            resolvedModel: "opencode-go/kimi-k3.1-pro",
            tier: null,
            label: "opencode-go/kimi-k3.1-pro",
            offeredEfforts: ["low", "high", "max"],
            defaultRange: null,
            availability: "unknown",
            availabilityNote: "cached-quota-unavailable",
          },
        ],
      },
    },
  },
  ladders: [],
  providerSwitches: ["claude"],
  rank: { status: "absent" },
};

it("renders Gemini catalog tiers, eligible @tier and pinned options, cached availability badges, and validateDraft errors without mutation controls", async () => {
  let nextResult: RoleRoutingValidateDraftResult = {
    status: "invalid",
    errors: [
      {
        code: "roles-strategy-scope",
        detail: "coordinator cutover strategies require the server project scope",
      },
    ],
  };
  const onValidateDraft = vi.fn(
    async (_input: RoleRoutingValidateDraftInput): Promise<RoleRoutingValidateDraftResult | null> =>
      nextResult,
  );

  await using screen = await render(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="project"
      hash="#role-orchestrator"
      data={sampleView}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={vi.fn()}
      onValidateDraft={onValidateDraft}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />,
  );

  const dialog = page.getByRole("dialog");
  await expect
    .element(dialog.getByText(/gemini-pro-orchestrator-neon · orchestrator/).first())
    .toBeVisible();
  await expect
    .element(dialog.getByText("Unavailable · Switched off in routing").first())
    .toBeVisible();
  await expect
    .element(dialog.getByText("Gemini · @orchestrator → gemini-pro-orchestrator-neon"))
    .toBeVisible();
  await expect
    .element(dialog.getByText("Claude · Claude Opus 5.5 (claude-opus-5-5)"))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Save/i })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /Undo/i })).not.toBeInTheDocument();

  await userEvent.click(dialog.getByRole("button", { name: "Validate draft" }));
  expect(onValidateDraft).toHaveBeenCalledWith({
    scope: "project",
    preset: "current",
    overrides: { orchestrator: { strategy: "role-table" } },
  });
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent(
      "Coordinator cutover strategies require the server Projects scope. (roles-strategy-scope: coordinator cutover strategies require the server project scope)",
    );

  nextResult = { status: "valid", errors: [] };
  await userEvent.click(dialog.getByRole("button", { name: "Ordered targets (1–4)" }));
  await userEvent.click(dialog.getByRole("button", { name: "Validate draft" }));
  expect(onValidateDraft).toHaveBeenLastCalledWith({
    scope: "project",
    preset: "current",
    overrides: {
      orchestrator: [{ provider: "gemini", model: "@orchestrator", effort: null }],
    },
  });
  await expect.element(dialog.getByText("Draft is valid for this scope.")).toBeVisible();

  await userEvent.click(dialog.getByRole("button", { name: "Close" }));
  await userEvent.click(screen.getByRole("button", { name: "OpenCode job roles" }));
  await expect.element(screen.getByText("OpenCode · opencode-go/kimi-k3.1-pro")).toBeVisible();

  await screen.rerender(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="project"
      hash="#role-orchestrator"
      data={sampleView}
      error={null}
      denied={true}
      canValidateDraft={false}
      onRefresh={vi.fn()}
      onValidateDraft={onValidateDraft}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />,
  );
  await expect
    .element(screen.getByText("Could not read Roles from this environment."))
    .toBeVisible();
  await expect
    .element(page.getByText("Gemini · @orchestrator → gemini-pro-orchestrator-neon"))
    .not.toBeInTheDocument();
});

it("preserves a role draft and its reason when a config conflict reloads the scope", async () => {
  const setRole = vi.fn(async () => "conflict" as const);
  const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));
  const renderRoles = (revision: number, hashPrefix: string) => {
    if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
    return (
      <RolesSettingsContent
        environmentLabel="uit-gwserver"
        requestedScope="project"
        hash="#role-orchestrator"
        data={{
          ...sampleView,
          writeSupported: true,
          snapshot: {
            ...sampleView.snapshot,
            revision,
            scopes: sampleView.snapshot.scopes.map((scope) =>
              scope.id === "project" ? { ...scope, hashPrefix } : scope,
            ),
          },
        }}
        error={null}
        denied={false}
        canValidateDraft={true}
        onRefresh={vi.fn()}
        onValidateDraft={onValidateDraft}
        writes={{ setRole }}
        selectScope={vi.fn()}
        selectAnchor={vi.fn()}
      />
    );
  };

  await using screen = await render(renderRoles(6, "abcdef01"));
  const dialog = page.getByRole("dialog");
  const editor = dialog.getByRole("group");
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );
  await userEvent.type(
    editor.getByRole("textbox", { name: "Reason" }),
    "Use the coordinator fallback",
  );
  await userEvent.click(editor.getByRole("button", { name: "Save role" }));
  await expect
    .element(
      dialog.getByText(
        "Roles changed elsewhere. Review the reloaded configuration before trying again.",
      ),
    )
    .toBeVisible();
  expect(setRole).toHaveBeenCalledWith({
    scope: "project",
    role: "orchestrator",
    rule: { strategy: "neon-then-codex" },
    expectRevision: 6,
    reason: "Use the coordinator fallback",
  });
  await screen.rerender(renderRoles(7, "fedcba98"));
  await expect
    .element(editor.getByRole("textbox", { name: "Reason" }))
    .toHaveValue("Use the coordinator fallback");
  await expect
    .element(dialog.getByRole("combobox", { name: "Draft strategy" }))
    .toHaveValue("neon-then-codex");
});

it("collapses inherited boards in the scope rail and highlights board snapshot overrides", async () => {
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const projectScope = sampleView.snapshot.scopes.find((scope) => scope.id === "project")!;
  const multiScopeView: RoleRoutingView = {
    ...sampleView,
    writeSupported: true,
    snapshot: {
      ...sampleView.snapshot,
      scopes: [
        ...sampleView.snapshot.scopes,
        {
          id: "project:router",
          label: "Router",
          source: "explicit-board-snapshot",
          preset: "current",
          hashPrefix: "a96baaaa",
          inheritsCoordinator: false,
          rules: {
            ...projectScope.rules,
            opencode_mechanical: [
              { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", variant: "low" },
            ],
          },
          explicitEntry: {
            preset: "current",
            overrides: {
              opencode_mechanical: [
                { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", variant: "low" },
              ],
            },
          },
        },
        {
          id: "project:g3",
          label: "G3",
          source: "inherited-project",
          preset: "current",
          hashPrefix: "abcdef01",
          inheritsCoordinator: false,
          rules: projectScope.rules,
        },
        {
          id: "project:setup",
          label: "Setup",
          source: "inherited-project",
          preset: "current",
          hashPrefix: "abcdef01",
          inheritsCoordinator: false,
          rules: projectScope.rules,
        },
      ],
    },
  };

  const selectScope = vi.fn();
  await using screen = await render(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="project:router"
      hash=""
      data={multiScopeView}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
      writes={{ setRole: vi.fn(async () => "saved" as const) }}
      selectScope={selectScope}
      selectAnchor={vi.fn()}
    />,
  );

  await expect.element(screen.getByText("2 boards inherit Projects")).toBeVisible();
  await expect.element(screen.getByText("1 override")).toBeVisible();
  await expect.element(screen.getByText("Overrides (1)")).toBeVisible();
  await expect.element(screen.getByText("opencode-go/deepseek-v4.1-flash")).toBeVisible();
  await expect.element(screen.getByText("Same as preset current (6)")).toBeVisible();

  await userEvent.click(screen.getByText("2 boards inherit Projects"));
  await userEvent.click(screen.getByRole("button", { name: "G3" }));
  expect(selectScope).toHaveBeenCalledWith("project:g3");
});
