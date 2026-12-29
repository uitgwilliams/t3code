import "~/index.css";
import type {
  RoleRoutingScope,
  RoleRoutingValidateDraftInput,
  RoleRoutingValidateDraftResult,
  RoleRoutingView,
} from "@t3tools/contracts/roleRouting";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { act, render } from "../../../test/render";
import { RolesSettingsContent } from "./RolesSettingsPanel";
import { RoleEditorSheet } from "./roles/RoleEditorSheet";
import type { RoleWrites, ScopeRule } from "./roles/types";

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
  await page.viewport(1280, 720);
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
  // Eligible options strategies show display labels, not raw strategy IDs
  await expect
    .element(dialog.getByRole("listitem").getByText("role table", { exact: true }))
    .toBeVisible();
  await expect.element(dialog.getByText("role-table", { exact: true })).not.toBeInTheDocument();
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
  const jobsToggle = screen.getByRole("button", { name: "OpenCode job roles" });
  await expect.element(jobsToggle).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(jobsToggle);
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

it("lets OpenCode job roles collapse and reopen when a job already has targets", async () => {
  await page.viewport(1280, 720);
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const data: RoleRoutingView = {
    ...sampleView,
    snapshot: {
      ...sampleView.snapshot,
      scopes: sampleView.snapshot.scopes.map((scope) =>
        scope.id === "project"
          ? {
              ...scope,
              rules: {
                ...scope.rules,
                opencode_mechanical: [{ provider: "opencode", model: "example/model" }],
              },
            }
          : scope,
      ),
    },
  };
  await using screen = await render(
    <RolesSettingsContent
      environmentLabel="Test host"
      requestedScope="project"
      hash=""
      data={data}
      error={null}
      denied={false}
      canValidateDraft={false}
      onRefresh={() => {}}
      onValidateDraft={async () => null}
      selectScope={() => {}}
      selectAnchor={() => {}}
    />,
  );

  const toggle = screen.getByRole("button", { name: "OpenCode job roles" });
  const job = screen.getByRole("heading", { name: "OpenCode mechanical", exact: true });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(job).toBeVisible();
  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(job).not.toBeInTheDocument();
  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(job).toBeVisible();
});

it("preserves a role draft and its reason when a config conflict reloads the scope", async () => {
  await page.viewport(1280, 720);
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
  const strategySelect = dialog.getByRole("combobox", { name: "Draft strategy" });
  await expect
    .element(strategySelect.getByRole("option", { name: "Neon then Codex" }))
    .toHaveAttribute("value", "neon-then-codex");
  await userEvent.selectOptions(strategySelect, "neon-then-codex");

  // Step 1: check draft and advance to Step 2 review plan
  await userEvent.click(editor.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  await expect.element(dialog.getByText("Live now")).toBeVisible();
  await expect.element(dialog.getByText("After apply")).toBeVisible();
  await expect.element(dialog.getByText("Neon then Codex").last()).toBeVisible();

  const applyButton = dialog.getByRole("button", { name: "Apply", exact: true });
  await expect.element(applyButton).toBeDisabled();
  await userEvent.type(
    dialog.getByRole("textbox", { name: "Reason" }),
    "Use the coordinator fallback",
  );
  await expect.element(applyButton).toBeEnabled();

  await userEvent.click(applyButton);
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
    .element(dialog.getByRole("textbox", { name: "Reason" }))
    .toHaveValue("Use the coordinator fallback");
  await expect
    .element(
      dialog.getByText("Configuration revision changed. Review the plan again before applying."),
    )
    .toBeVisible();
  await expect.element(applyButton).toBeDisabled();
  await userEvent.click(dialog.getByRole("button", { name: "Back" }));
  await expect
    .element(dialog.getByRole("combobox", { name: "Draft strategy" }))
    .toHaveValue("neon-then-codex");
});

it("collapses inherited boards in the scope rail and highlights board snapshot overrides", async () => {
  await page.viewport(1280, 720);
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
  const renderMultiScope = (scopeId: string) => (
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope={scopeId}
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
    />
  );
  await using screen = await render(renderMultiScope("project:router"));

  await expect.element(screen.getByText("2 boards inherit Projects")).toBeVisible();
  await expect.element(screen.getByText("1 override")).toBeVisible();
  await expect
    .element(screen.getByText("Board snapshot · overrides OpenCode mechanical"))
    .toBeVisible();
  await expect.element(screen.getByText("Overrides (1)")).toBeVisible();
  await expect.element(screen.getByText("DeepSeek V4.1 Flash")).toBeVisible();
  await expect.element(screen.getByText("Same as preset current (6)")).toBeVisible();

  const inheritedToggle = screen.getByRole("button", { name: /2 boards inherit Projects/ });
  await userEvent.click(inheritedToggle);
  await userEvent.click(screen.getByRole("button", { name: "G3" }));
  expect(selectScope).toHaveBeenCalledWith("project:g3");

  // Inherited-board disclosure can still collapse while an inherited board is selected
  await screen.rerender(renderMultiScope("project:g3"));
  await expect.element(inheritedToggle).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(inheritedToggle);
  await expect.element(inheritedToggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByRole("button", { name: /^G3/ })).not.toBeInTheDocument();
});

function buildBoardView(): RoleRoutingView {
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const projectScope = sampleView.snapshot.scopes.find((scope) => scope.id === "project")!;
  return {
    ...sampleView,
    writeSupported: true,
    history: [
      {
        auditId: "audit-latest",
        revision: 6,
        timestampEt: "Dec 11, 6:58 PM",
        scope: "project:router",
        actorKind: "gui",
        operationSummary: "created",
        overrides: { added: 1, changed: 0, cleared: 0 },
        restore: { before: null, after: { preset: "current", overrides: {} } },
      },
    ],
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
          inheritsCoordinator: true,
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
          inheritsCoordinator: true,
          rules: projectScope.rules,
        },
      ],
    },
  };
}

it("renders phone view as read-only drill-down and hides Edit on inherited boards on desktop", async () => {
  const boardView = buildBoardView();
  await page.viewport(390, 844);
  try {
    let selectedScope = "project:router";
    const selectScope = vi.fn((scopeId: string) => {
      selectedScope = scopeId;
    });
    const renderPhone = (scopeId: string, hash = "") => (
      <RolesSettingsContent
        environmentLabel="uit-gwserver"
        requestedScope={scopeId}
        hash={hash}
        data={boardView}
        error={null}
        denied={false}
        canValidateDraft={true}
        onRefresh={vi.fn()}
        onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
        writes={{
          setRole: vi.fn(async () => "saved" as const),
          setPreset: vi.fn(async () => "saved" as const),
          rollback: vi.fn(async () => "saved" as const),
        }}
        selectScope={selectScope}
        selectAnchor={vi.fn()}
      />
    );

    await using screen = await render(renderPhone(selectedScope));

    // Phone view is always read-only: Read-only badge shown, no Refresh/Edit/Scope actions
    await expect.element(screen.getByText("Read-only")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Scope actions ▾" }))
      .not.toBeInTheDocument();

    // Screen 1: scope list only (not stacked with detail cards)
    await expect.element(screen.getByText("Scopes with own rules")).toBeVisible();
    await expect.element(screen.getByText("Overrides (1)")).not.toBeInTheDocument();

    // Timing notice stacks at 390px ("How timing works" is below the sentence)
    const timingSummary = document.querySelector("details summary")!;
    const [sentenceSpan, toggleSpan] = Array.from(timingSummary.children) as HTMLElement[];
    expect(toggleSpan!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      sentenceSpan!.getBoundingClientRect().bottom - 1,
    );

    // Tapping Router drills into the scope detail screen
    await userEvent.click(screen.getByRole("button", { name: /Router/ }));
    expect(selectScope).toHaveBeenCalledWith("project:router");
    await expect.element(screen.getByRole("button", { name: /Roles/ })).toBeVisible();
    await expect.element(screen.getByText("Scopes with own rules")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Overrides (1)")).toBeVisible();
    await expect.element(screen.getByText("DeepSeek V4.1 Flash")).toBeVisible();
    await expect.element(screen.getByText("Inherited from Projects (1)")).toBeVisible();
    await expect.element(screen.getByText("Same as preset current (5)")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();

    // Closed disclosures must not mount hidden catalog entries
    await expect
      .element(page.getByText(/gemini-pro-orchestrator-neon · orchestrator/))
      .not.toBeInTheDocument();

    // History tab at 390px is read-only (no Undo latest / Restore buttons)
    await screen.rerender(renderPhone("project:router", "#history"));
    await expect
      .element(screen.getByRole("button", { name: "Undo latest" }))
      .not.toBeInTheDocument();

    // Desktop inherited board (G3): banner role picker opens any eligible role
    await page.viewport(1280, 720);
    await screen.rerender(renderPhone("project:g3"));

    await expect
      .element(screen.getByRole("button", { name: "Scope actions ▾" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText(/One role table, the same in every scope\./))
      .toBeVisible();
    await expect.element(screen.getByText("Codex @cu")).toBeVisible();

    // An inherited board has no rules of its own to edit: no per-role Edit,
    // and the banner picker offers every role, core and OpenCode alike.
    await expect.element(screen.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    const rolePicker = screen.getByRole("combobox", { name: "Role to override or validate" });
    const pickerValues = Array.from(
      (rolePicker.element() as HTMLSelectElement).options,
      (option) => option.value,
    );
    expect(pickerValues).toEqual(
      expect.arrayContaining(["orchestrator", "worker", "reviewer", "opencode_mechanical"]),
    );

    await userEvent.selectOptions(rolePicker, "worker");
    await userEvent.click(screen.getByRole("button", { name: "Add override for G3" }));
    await expect.element(page.getByRole("dialog").getByText(/Worker · G3/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Close" }));

    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Role to override or validate" }),
      "opencode_mechanical",
    );
    await userEvent.click(screen.getByRole("button", { name: "Add override for G3" }));
    await expect
      .element(page.getByRole("dialog").getByText(/OpenCode mechanical · G3/))
      .toBeVisible();
  } finally {
    await page.viewport(1280, 720);
  }
});

function undersizedTouchTargets(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>("button, summary, select, a[href], [role='tab']"),
  ).flatMap((element) => {
    const { width, height } = element.getBoundingClientRect();
    if (width === 0 || height === 0 || height >= 44) return [];
    const name = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
    return [`${element.tagName.toLowerCase()} "${name.slice(0, 48)}" ${Math.round(height)}px`];
  });
}

it.each([390, 700])("keeps every phone control at least 44px tall at %ipx", async (width) => {
  await page.viewport(width, 844);
  try {
    let selectedScope = "project:router";
    const renderPhone = (scopeId: string, hash = "") => (
      <RolesSettingsContent
        environmentLabel="uit-gwserver"
        requestedScope={scopeId}
        hash={hash}
        data={buildBoardView()}
        error={null}
        denied={false}
        canValidateDraft={true}
        onRefresh={vi.fn()}
        onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
        writes={{ setRole: vi.fn(async () => "saved" as const) }}
        selectScope={(scopeId: string) => {
          selectedScope = scopeId;
        }}
        selectAnchor={vi.fn()}
      />
    );
    await using screen = await render(renderPhone(selectedScope));

    // Scope list screen, with the timing notice opened
    await expect.element(screen.getByText("Scopes with own rules")).toBeVisible();
    await userEvent.click(screen.getByText(/How timing works/));
    expect(undersizedTouchTargets()).toEqual([]);

    // Scope detail screen, with a role card's details opened
    await userEvent.click(screen.getByRole("button", { name: /Router/ }));
    await screen.rerender(renderPhone(selectedScope));
    await expect.element(screen.getByText("Overrides (1)")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show" }).first());
    await userEvent.click(
      screen
        .getByRole("button", { name: /Conditional routes, eligible models and ladders/ })
        .first(),
    );
    expect(undersizedTouchTargets()).toEqual([]);

    // History tab
    await screen.rerender(renderPhone(selectedScope, "#history"));
    expect(undersizedTouchTargets()).toEqual([]);
  } finally {
    await page.viewport(1280, 720);
  }
});

it("renders RoleEditorSheet visible and interactive above a z-50 Settings dialog", async () => {
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const snapshot = sampleView.snapshot;
  const setRole = vi.fn(async () => "saved" as const);
  const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));
  const onRefresh = vi.fn();
  const selectScope = vi.fn();
  const selectAnchor = vi.fn();
  const renderAboveDialog = (revision: number) => (
    <Dialog open={true}>
      <DialogPopup>
        <RolesSettingsContent
          environmentLabel="uit-gwserver"
          requestedScope="project"
          hash=""
          data={{ ...sampleView, writeSupported: true, snapshot: { ...snapshot, revision } }}
          error={null}
          denied={false}
          canValidateDraft={true}
          onRefresh={onRefresh}
          onValidateDraft={onValidateDraft}
          writes={{ setRole }}
          selectScope={selectScope}
          selectAnchor={selectAnchor}
        />
      </DialogPopup>
    </Dialog>
  );

  await page.viewport(1280, 800);
  await using screen = await render(renderAboveDialog(6));

  await userEvent.click(page.getByRole("button", { name: "Edit" }).first());
  const sheetEl = document.querySelector<HTMLElement>('[data-slot="role-editor-sheet"]');
  expect(sheetEl).not.toBeNull();
  const rect = sheetEl!.getBoundingClientRect();
  expect(rect.width).toBeGreaterThan(300);
  expect(rect.width).toBeLessThanOrEqual(470);

  // Hit-testing the center of the sheet must land inside the sheet, not behind the Settings dialog
  const topElement = document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  );
  expect(topElement).not.toBeNull();
  expect(sheetEl!.contains(topElement)).toBe(true);

  // Interactive draft -> review -> apply works on top of the dialog
  await userEvent.click(page.getByRole("button", { name: "Check draft and review plan" }));
  await userEvent.type(page.getByRole("textbox", { name: "Reason" }), "Confirm above dialog");
  await userEvent.click(page.getByRole("button", { name: "Apply", exact: true }));
  expect(setRole).toHaveBeenCalledTimes(1);
  await expect.element(page.getByText("Roles updated", { exact: true })).toBeVisible();
  // Before the async refresh lands, confirmation must not show the stale pre-write revision.
  await expect.element(page.getByText("New rules are live for new work.")).toBeVisible();
  await expect.element(page.getByText("Revision 6 is live for new work.")).not.toBeInTheDocument();

  await screen.rerender(renderAboveDialog(7));
  await expect.element(page.getByText("Revision 7 is live for new work.")).toBeVisible();
});

it("renders single hash line, Host scope badge, Undo latest without Actor column, unavailable snapshot reads, and completed missing-options state", async () => {
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const historyView: RoleRoutingView = {
    ...sampleView,
    writeSupported: true,
    history: [
      {
        auditId: "audit-1",
        revision: 6,
        timestampEt: "2026-12-14 14:00 ET",
        scope: "project",
        actorKind: "gui",
        operationSummary: "updated",
        overrides: { added: 1, changed: 0, cleared: 0 },
        restore: { before: null, after: { preset: "current", overrides: {} } },
      },
    ],
  };

  await page.viewport(1280, 720);
  await using screen = await render(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="general"
      hash=""
      data={historyView}
      error={null}
      denied={false}
      canValidateDraft={true}
      isQueryPending={false}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
      writes={{ rollback: vi.fn(async () => "saved" as const) }}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />,
  );

  // Single hash line and Host scope badge copy
  await expect.element(screen.getByText("Host scope · no overrides")).toBeVisible();
  expect(document.body.textContent?.match(/Live scope hash/g)?.length).toBe(1);
  await expect.element(screen.getByText("12345678").first()).toBeVisible();

  // History desktop table has no Actor column and labels latest action "Undo latest"
  await screen.rerender(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="general"
      hash="#history"
      data={historyView}
      error={null}
      denied={false}
      canValidateDraft={true}
      isQueryPending={false}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
      writes={{ rollback: vi.fn(async () => "saved" as const) }}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />,
  );
  await expect.element(screen.getByRole("table").getByText("Actor")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Undo latest" })).toBeVisible();

  // Completed options response for a different scope does not stay stuck on "Updating..."
  await screen.rerender(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="general"
      hash="#role-orchestrator"
      data={historyView}
      error={null}
      denied={false}
      canValidateDraft={true}
      isQueryPending={false}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />,
  );
  await expect
    .element(
      page
        .getByRole("dialog")
        .getByText("Eligible options are unavailable for this scope.")
        .first(),
    )
    .toBeVisible();

  // Unavailable snapshot still renders Escalation ranking snapshot and Router gaps
  await screen.rerender(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="general"
      hash=""
      data={{
        ...historyView,
        snapshot: { status: "unavailable", reason: "router-gap-pure-read-only-show" },
      }}
      error={null}
      denied={false}
      canValidateDraft={false}
      isQueryPending={false}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => null)}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("Escalation ranking snapshot")).toBeVisible();
  await expect.element(screen.getByText("No accepted ranking snapshot.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Router gaps" })).toBeVisible();
});

it("shows live and proposed target chains with min, default, and max effort side by side before apply", async () => {
  await page.viewport(1280, 720);
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const targetChainView: RoleRoutingView = {
    ...sampleView,
    writeSupported: true,
    snapshot: {
      ...sampleView.snapshot,
      scopes: sampleView.snapshot.scopes.map((scope) =>
        scope.id === "project"
          ? {
              ...scope,
              rules: {
                ...scope.rules,
                orchestrator: [
                  {
                    provider: "claude",
                    model: "claude-opus-5-5",
                    effort: { min: "low", default: "medium", max: "high" },
                  },
                  {
                    provider: "gemini",
                    model: "@orchestrator",
                    effort: null,
                  },
                ],
              },
            }
          : scope,
      ),
    },
  };

  await using _screen = await render(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="project"
      hash="#role-orchestrator"
      data={targetChainView}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
      writes={{ setRole: vi.fn(async () => "saved" as const) }}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />,
  );

  const dialog = page.getByRole("dialog");
  const editor = dialog.getByRole("group");
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Target #1 min effort" }),
    "medium",
  );
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Target #1 default effort" }),
    "high",
  );

  await userEvent.click(editor.getByRole("button", { name: "Check draft and review plan" }));
  await expect
    .element(
      dialog.getByText(
        "claude · claude-opus-5-5 (min low, default medium, max high) → gemini · @orchestrator (Effort: null)",
      ),
    )
    .toBeVisible();
  await expect
    .element(
      dialog.getByText(
        "claude · claude-opus-5-5 (min medium, default high, max high) → gemini · @orchestrator (Effort: null)",
      ),
    )
    .toBeVisible();
  const applyButton = dialog.getByRole("button", { name: "Apply", exact: true });
  await expect.element(applyButton).toBeDisabled();
  await userEvent.type(dialog.getByRole("textbox", { name: "Reason" }), "Raise effort floor");
  await expect.element(applyButton).toBeEnabled();
});

it("keeps untouched target inputs and focus through validation until the source rule changes", async () => {
  await page.viewport(1280, 720);
  const snapshot = sampleView.snapshot;
  if (snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const onValidateDraft = async (): Promise<RoleRoutingValidateDraftResult> => ({
    status: "invalid",
    errors: [{ code: "roles-strategy-scope", detail: "Fixture draft rejected" }],
  });
  const renderRoles = (revision: number, model: string) => (
    <RolesSettingsContent
      environmentLabel="Test host"
      requestedScope="project"
      hash="#role-orchestrator"
      data={{
        ...sampleView,
        writeSupported: true,
        snapshot: {
          ...snapshot,
          revision,
          scopes: snapshot.scopes.map((scope) =>
            scope.id === "project"
              ? {
                  ...scope,
                  hashPrefix: String(revision),
                  rules: {
                    ...scope.rules,
                    orchestrator: [
                      { provider: "claude", model, effort: null },
                      { provider: "gemini", model: "@orchestrator", effort: null },
                    ],
                  },
                }
              : scope,
          ),
        },
      }}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={() => {}}
      onValidateDraft={onValidateDraft}
      writes={{ setRole: async () => "saved" }}
      selectScope={() => {}}
      selectAnchor={() => {}}
    />
  );

  await using screen = await render(renderRoles(6, "claude-opus-5-5"));
  const dialog = page.getByRole("dialog");
  const model = dialog.getByRole("combobox", { name: "Target #1 model" });
  const first = model.element() as HTMLSelectElement;
  const second = dialog.getByRole("combobox", { name: "Target #2 model" }).element();
  first.focus();
  const validate = dialog.getByRole("button", { name: "Check draft and review plan" });
  (validate.element() as HTMLButtonElement).click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  expect(model.element()).toBe(first);
  expect(dialog.getByRole("combobox", { name: "Target #2 model" }).element()).toBe(second);
  expect(document.activeElement).toBe(first);

  await screen.rerender(renderRoles(7, "claude-opus-5-5"));
  expect(model.element()).toBe(first);
  expect(document.activeElement).toBe(first);

  await screen.rerender(renderRoles(8, "changed-model"));
  expect(model.element()).not.toBe(first);
  await expect.element(model).toHaveValue("claude:changed-model");
});

function readOnlyRoles(
  data: RoleRoutingView,
  onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult>,
) {
  return (
    <RolesSettingsContent
      environmentLabel="Test host"
      requestedScope="project"
      hash="#role-orchestrator"
      data={data}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={() => {}}
      onValidateDraft={onValidateDraft}
      selectScope={() => {}}
      selectAnchor={() => {}}
    />
  );
}

function withProjectHash(hashPrefix: string): RoleRoutingView {
  const snapshot = sampleView.snapshot;
  if (snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  return {
    ...sampleView,
    snapshot: {
      ...snapshot,
      scopes: snapshot.scopes.map((scope) =>
        scope.id === "project" ? { ...scope, hashPrefix } : scope,
      ),
    },
  };
}

it("clears read-only validation on a hash-only refresh and keeps the edited input", async () => {
  await page.viewport(1280, 720);
  const validate = async (): Promise<RoleRoutingValidateDraftResult> => ({
    status: "valid",
    errors: [],
  });
  await using screen = await render(readOnlyRoles(sampleView, validate));
  const dialog = page.getByRole("dialog");
  await userEvent.click(dialog.getByRole("button", { name: "Ordered targets (1–4)" }));
  const model = dialog.getByRole("combobox", { name: "Target #1 model" });
  await userEvent.selectOptions(model, "claude:claude-opus-5-5");
  await userEvent.click(dialog.getByRole("button", { name: "Validate draft" }));
  const feedback = dialog.getByText("Draft is valid for this scope.");
  await expect.element(feedback).toBeVisible();
  const input = model.element();
  (input as HTMLSelectElement).focus();

  await screen.rerender(readOnlyRoles(withProjectHash("fedcba98"), validate));

  expect(model.element()).toBe(input);
  expect(document.activeElement).toBe(input);
  await expect.element(model).toHaveValue("claude:claude-opus-5-5");
  await expect.element(feedback).not.toBeInTheDocument();
});

it("ignores a late read-only validation response for a superseded hash", async () => {
  await page.viewport(1280, 720);
  const response = Promise.withResolvers<RoleRoutingValidateDraftResult>();
  const validate = () => response.promise;
  await using screen = await render(readOnlyRoles(sampleView, validate));
  const dialog = page.getByRole("dialog");
  await userEvent.click(dialog.getByRole("button", { name: "Validate draft" }));
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeDisabled();
  await screen.rerender(readOnlyRoles(withProjectHash("fedcba98"), validate));

  await act(() => response.resolve({ status: "valid", errors: [] }));

  await expect.element(dialog.getByText("Draft is valid for this scope.")).not.toBeInTheDocument();
  await expect.element(dialog.getByRole("button", { name: "Validate draft" })).toBeEnabled();
});

it("keeps an untouched fallback input when only target availability refreshes", async () => {
  await page.viewport(1280, 720);
  const options = sampleView.options;
  const roleOptions = options?.roles.opencode_mechanical;
  const scope =
    sampleView.snapshot.status === "available"
      ? sampleView.snapshot.scopes.find((item) => item.id === "project")
      : undefined;
  if (!options || !roleOptions || !scope) throw new Error("Expected fixture scope and options");
  const editor = (targets: typeof roleOptions.targets) => (
    <RoleEditorSheet
      open
      roleId="opencode_mechanical"
      roleLabel="OpenCode mechanical"
      scope={scope}
      data={{
        ...sampleView,
        options: {
          ...options,
          roles: {
            ...options.roles,
            opencode_mechanical: { ...roleOptions, targets },
          },
        },
      }}
      inheritedBoardNames={[]}
      canValidateDraft={false}
      onValidateDraft={async () => null}
      onRefresh={() => {}}
      onClose={() => {}}
    />
  );
  await using screen = await render(editor(roleOptions.targets));
  const model = page.getByRole("dialog").getByRole("combobox", { name: "Target #1 model" });
  const input = model.element();

  await screen.rerender(
    editor(
      roleOptions.targets.map((target) => ({
        ...target,
        availability: "available",
        availabilityNote: null,
      })),
    ),
  );

  expect(model.element()).toBe(input);
});

it("keeps saved OpenCode overrides and their Edit action visible in General and Projects", async () => {
  await page.viewport(1280, 720);
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const openCodeOverride = [
    { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", variant: "low" },
  ] as const;
  const openCodeOverrideView: RoleRoutingView = {
    ...sampleView,
    writeSupported: true,
    snapshot: {
      ...sampleView.snapshot,
      scopes: sampleView.snapshot.scopes.map((scope) => ({
        ...scope,
        rules: {
          ...scope.rules,
          opencode_mechanical: [...openCodeOverride],
        },
        explicitEntry: {
          preset: scope.preset,
          overrides: {
            opencode_mechanical: [...openCodeOverride],
          },
        },
      })),
    },
  };

  const renderScope = (scopeId: "general" | "project") => (
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope={scopeId}
      hash=""
      data={openCodeOverrideView}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
      writes={{ setRole: vi.fn(async () => "saved" as const) }}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />
  );

  await using screen = await render(renderScope("project"));
  await expect
    .element(screen.getByText("Projects default · overrides OpenCode mechanical"))
    .toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "OpenCode mechanical" })).toBeVisible();
  await expect.element(screen.getByText("DeepSeek V4.1 Flash")).toBeVisible();

  const openCodeSection = screen.getByRole("heading", { name: "OpenCode mechanical" }).element()
    .parentElement!.parentElement!;
  const projectEditButton = openCodeSection.querySelector("button");
  expect(projectEditButton?.textContent).toBe("Edit");
  await userEvent.click(projectEditButton!);
  await expect
    .element(page.getByRole("dialog").getByText(/OpenCode mechanical · Projects/))
    .toBeVisible();
  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Close" }));

  await screen.rerender(renderScope("general"));
  await expect
    .element(screen.getByText("Host scope · overrides OpenCode mechanical"))
    .toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "OpenCode mechanical" })).toBeVisible();
  await expect.element(screen.getByText("DeepSeek V4.1 Flash")).toBeVisible();
});

it("opens the scope role list and targeted role card on a narrow deep link", async () => {
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const projectScope = sampleView.snapshot.scopes.find((scope) => scope.id === "project")!;
  const snapshotView: RoleRoutingView = {
    ...sampleView,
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
      ],
    },
  };

  await page.viewport(390, 844);
  try {
    const selectAnchor = vi.fn();
    const renderNarrow = (scopeId: string, hash: string) => (
      <RolesSettingsContent
        environmentLabel="uit-gwserver"
        requestedScope={scopeId}
        hash={hash}
        data={snapshotView}
        error={null}
        denied={false}
        canValidateDraft={true}
        onRefresh={vi.fn()}
        onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
        selectScope={vi.fn()}
        selectAnchor={selectAnchor}
      />
    );

    await using screen = await render(renderNarrow("project", "#role-worker"));
    await expect.element(screen.getByText("Scopes with own rules")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Roles/ })).toBeVisible();
    const workerCard = document.getElementById("role-worker");
    expect(workerCard).not.toBeNull();
    const workerToggle = workerCard!.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(workerToggle?.getAttribute("aria-expanded")).toBe("true");
    const orchestratorCard = document.getElementById("role-orchestrator");
    expect(
      orchestratorCard
        ?.querySelector<HTMLButtonElement>("button[aria-expanded]")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    // Going back to the scope list clears the anchor, and a later deep link re-opens Worker
    await userEvent.click(screen.getByRole("button", { name: /Roles/ }));
    expect(selectAnchor).toHaveBeenCalledWith("");
    await screen.rerender(renderNarrow("project", ""));
    await expect.element(screen.getByText("Scopes with own rules")).toBeVisible();

    await screen.rerender(renderNarrow("project:router", "#role-worker"));
    await expect.element(screen.getByText("Scopes with own rules")).not.toBeInTheDocument();
    const snapshotWorkerRow = document.getElementById("role-worker");
    expect(snapshotWorkerRow).not.toBeNull();
    await expect.element(screen.getByRole("button", { name: "Hide" })).toBeVisible();
  } finally {
    await page.viewport(1280, 720);
  }
});

it("reopens the desktop role sheet when the same role hash is selected again after closing", async () => {
  await page.viewport(1280, 720);
  const selectAnchor = vi.fn();
  const renderDesktop = (hash: string) => (
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="project"
      hash={hash}
      data={{ ...sampleView, writeSupported: true }}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => ({ status: "valid" as const, errors: [] }))}
      writes={{ setRole: vi.fn(async () => "saved" as const) }}
      selectScope={vi.fn()}
      selectAnchor={selectAnchor}
    />
  );

  await using screen = await render(renderDesktop("#role-worker"));
  await expect.element(page.getByRole("dialog").getByText(/Worker · Projects/)).toBeVisible();

  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Close" }));
  expect(selectAnchor).toHaveBeenCalledWith("");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await screen.rerender(renderDesktop(""));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await screen.rerender(renderDesktop("#role-worker"));
  await expect.element(page.getByRole("dialog").getByText(/Worker · Projects/)).toBeVisible();
});

it("shows the effective escalation order alongside stored escalation targets", async () => {
  await page.viewport(1280, 720);
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const escalationTargetsView: RoleRoutingView = {
    ...sampleView,
    snapshot: {
      ...sampleView.snapshot,
      scopes: sampleView.snapshot.scopes.map((scope) =>
        scope.id === "project"
          ? {
              ...scope,
              rules: {
                ...scope.rules,
                escalation: [{ provider: "claude", model: "claude-opus-5-5", effort: null }],
              },
            }
          : scope,
      ),
    },
  };

  await using _screen = await render(
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="project"
      hash=""
      data={escalationTargetsView}
      error={null}
      denied={false}
      canValidateDraft={false}
      onRefresh={vi.fn()}
      onValidateDraft={vi.fn(async () => null)}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />,
  );

  const escalationCard = document.getElementById("role-escalation");
  expect(escalationCard).not.toBeNull();
  expect(escalationCard!.textContent).toContain("Pre-cap canary and at cap, all builders");
  expect(escalationCard!.textContent).toContain("Codex frontier");
  expect(escalationCard!.textContent).toContain("Codex main");
  expect(escalationCard!.textContent).toContain(
    "The escalation runtime ignores the stored target list.",
  );
  expect(escalationCard!.textContent).toContain("Opus 5.5");
});

function renderOrchestratorEditor(
  revision: number,
  onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult | null>,
) {
  if (sampleView.snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  return (
    <RolesSettingsContent
      environmentLabel="uit-gwserver"
      requestedScope="project"
      hash="#role-orchestrator"
      data={{
        ...sampleView,
        writeSupported: true,
        snapshot: { ...sampleView.snapshot, revision },
      }}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={vi.fn()}
      onValidateDraft={onValidateDraft}
      writes={{ setRole: vi.fn(async () => "saved" as const) }}
      selectScope={vi.fn()}
      selectAnchor={vi.fn()}
    />
  );
}

it("ignores a draft check that a newer draft has superseded", async () => {
  await page.viewport(1280, 720);
  let resolveStaleCheck: (result: RoleRoutingValidateDraftResult | null) => void = () => {};
  const onValidateDraft = vi
    .fn<(input: RoleRoutingValidateDraftInput) => Promise<RoleRoutingValidateDraftResult | null>>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleCheck = resolve;
        }),
    )
    .mockResolvedValueOnce({
      status: "invalid",
      errors: [{ code: "roles-strategy-scope", detail: "newer draft check result" }],
    });
  await using _screen = await render(renderOrchestratorEditor(6, onValidateDraft));
  const dialog = page.getByRole("dialog");
  const strategySelect = dialog.getByRole("combobox", { name: "Draft strategy" });
  const checkButton = dialog.getByRole("button", { name: "Check draft and review plan" });

  await userEvent.selectOptions(strategySelect, "neon-then-codex");
  await userEvent.click(checkButton);
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeVisible();

  // The draft changes while the check is in flight; its answer no longer applies.
  await userEvent.selectOptions(strategySelect, "role-table");
  resolveStaleCheck({ status: "valid", errors: [] });
  await onValidateDraft.mock.results[0]!.value;

  // Checking the newer draft lands after the stale answer, so its result is the one shown.
  await userEvent.click(checkButton);
  await expect.element(dialog.getByText(/newer draft check result/)).toBeVisible();
  await expect.element(dialog.getByText("Live now")).not.toBeInTheDocument();
  await expect.element(strategySelect).toHaveValue("role-table");
});

it("shows a failed recheck's error on the review screen and cancels an in-flight recheck on Back", async () => {
  await page.viewport(1280, 720);
  let resolveCancelledRecheck: (result: RoleRoutingValidateDraftResult | null) => void = () => {};
  const onValidateDraft = vi
    .fn<(input: RoleRoutingValidateDraftInput) => Promise<RoleRoutingValidateDraftResult | null>>()
    .mockResolvedValueOnce({ status: "valid", errors: [] })
    .mockResolvedValueOnce(null)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCancelledRecheck = resolve;
        }),
    );
  await using screen = await render(renderOrchestratorEditor(6, onValidateDraft));
  const dialog = page.getByRole("dialog");

  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );
  await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Live now")).toBeVisible();

  // Roles change elsewhere; the plan must be checked again, and that check fails.
  await screen.rerender(renderOrchestratorEditor(7, onValidateDraft));
  await userEvent.click(dialog.getByRole("button", { name: "Re-check plan" }));

  await expect
    .element(dialog.getByText("Could not validate draft on this environment."))
    .toBeVisible();
  await expect.element(dialog.getByText("Live now")).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();

  // Starting another recheck and clicking Back before it settles returns to an editable draft.
  await userEvent.click(dialog.getByRole("button", { name: "Re-check plan" }));
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "Back" }));

  const checkButton = dialog.getByRole("button", { name: "Check draft and review plan" });
  await expect.element(checkButton).toBeEnabled();
  await expect.element(dialog.getByText("Live now")).not.toBeInTheDocument();

  resolveCancelledRecheck({ status: "valid", errors: [] });
  await onValidateDraft.mock.results[2]!.value;

  await expect.element(checkButton).toBeEnabled();
  await expect.element(dialog.getByText("Live now")).not.toBeInTheDocument();
  await expect
    .element(dialog.getByRole("combobox", { name: "Draft strategy" }))
    .toHaveValue("neon-then-codex");
});

function editableRoles(params: {
  readonly revision: number;
  readonly hashPrefix: string;
  readonly preset?: RoleRoutingScope["preset"];
  readonly orchestratorRule?: ScopeRule;
  readonly onValidateDraft: (
    input: RoleRoutingValidateDraftInput,
  ) => Promise<RoleRoutingValidateDraftResult | null>;
  readonly setRole?: RoleWrites["setRole"];
}) {
  const snapshot = sampleView.snapshot;
  if (snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  return (
    <RolesSettingsContent
      environmentLabel="Test host"
      requestedScope="project"
      hash="#role-orchestrator"
      data={{
        ...sampleView,
        writeSupported: true,
        snapshot: {
          ...snapshot,
          revision: params.revision,
          scopes: snapshot.scopes.map((scope) =>
            scope.id === "project"
              ? {
                  ...scope,
                  hashPrefix: params.hashPrefix,
                  preset: params.preset ?? scope.preset,
                  rules: params.orchestratorRule
                    ? { ...scope.rules, orchestrator: params.orchestratorRule }
                    : scope.rules,
                }
              : scope,
          ),
        },
      }}
      error={null}
      denied={false}
      canValidateDraft={true}
      onRefresh={() => {}}
      onValidateDraft={params.onValidateDraft}
      writes={{ setRole: params.setRole ?? (async () => "saved") }}
      selectScope={() => {}}
      selectAnchor={() => {}}
    />
  );
}

it("marks an editable review plan stale when the scope hash changes at the same revision", async () => {
  await page.viewport(1280, 720);
  const setRole = vi.fn(async () => "saved" as const);
  const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));

  await using screen = await render(
    editableRoles({ revision: 6, hashPrefix: "abcdef01", onValidateDraft, setRole }),
  );
  const dialog = page.getByRole("dialog");
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );
  await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();

  const applyButton = dialog.getByRole("button", { name: "Apply", exact: true });
  await userEvent.type(
    dialog.getByRole("textbox", { name: "Reason" }),
    "Switch coordinator strategy",
  );
  await expect.element(applyButton).toBeEnabled();

  await screen.rerender(
    editableRoles({ revision: 6, hashPrefix: "fedcba98", onValidateDraft, setRole }),
  );

  await expect.element(dialog.getByText("Draft is valid for this scope")).not.toBeInTheDocument();
  await expect
    .element(
      dialog.getByText("Configuration revision changed. Review the plan again before applying."),
    )
    .toBeVisible();
  await expect.element(applyButton).toBeDisabled();
  await expect
    .element(dialog.getByRole("textbox", { name: "Reason" }))
    .toHaveValue("Switch coordinator strategy");

  await userEvent.click(dialog.getByRole("button", { name: "Re-check plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  await expect.element(applyButton).toBeEnabled();

  await userEvent.click(applyButton);
  expect(setRole).toHaveBeenCalledWith({
    scope: "project",
    role: "orchestrator",
    rule: { strategy: "neon-then-codex" },
    expectRevision: 6,
    reason: "Switch coordinator strategy",
  });
});

it("ignores a late invalid check started before the live rules changed", async () => {
  await page.viewport(1280, 720);
  const firstCheck = Promise.withResolvers<RoleRoutingValidateDraftResult>();
  const onValidateDraft = vi
    .fn<(input: RoleRoutingValidateDraftInput) => Promise<RoleRoutingValidateDraftResult | null>>()
    .mockImplementationOnce(() => firstCheck.promise)
    .mockResolvedValueOnce({ status: "valid", errors: [] });

  await using screen = await render(
    editableRoles({ revision: 6, hashPrefix: "abcdef01", onValidateDraft }),
  );
  const dialog = page.getByRole("dialog");
  const strategySelect = dialog.getByRole("combobox", { name: "Draft strategy" });
  const checkButton = dialog.getByRole("button", { name: "Check draft and review plan" });

  await userEvent.selectOptions(strategySelect, "neon-then-codex");
  await userEvent.click(checkButton);
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeDisabled();

  await screen.rerender(editableRoles({ revision: 6, hashPrefix: "fedcba98", onValidateDraft }));
  await expect.element(checkButton).toBeEnabled();

  await act(() =>
    firstCheck.resolve({
      status: "invalid",
      errors: [{ code: "roles-strategy-scope", detail: "stale rules error" }],
    }),
  );

  await expect.element(dialog.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(checkButton).toBeEnabled();
  await expect.element(strategySelect).toHaveValue("neon-then-codex");

  await userEvent.click(checkButton);
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
});

it("does not open review for a late valid check started before the live rules changed", async () => {
  await page.viewport(1280, 720);
  const firstCheck = Promise.withResolvers<RoleRoutingValidateDraftResult>();
  const recheck = Promise.withResolvers<RoleRoutingValidateDraftResult>();
  const onValidateDraft = vi
    .fn<(input: RoleRoutingValidateDraftInput) => Promise<RoleRoutingValidateDraftResult | null>>()
    .mockImplementationOnce(() => firstCheck.promise)
    .mockResolvedValueOnce({ status: "valid", errors: [] })
    .mockImplementationOnce(() => recheck.promise);

  await using screen = await render(
    editableRoles({ revision: 6, hashPrefix: "abcdef01", onValidateDraft }),
  );
  const dialog = page.getByRole("dialog");
  const strategySelect = dialog.getByRole("combobox", { name: "Draft strategy" });
  const checkButton = dialog.getByRole("button", { name: "Check draft and review plan" });

  await userEvent.selectOptions(strategySelect, "neon-then-codex");
  await userEvent.click(checkButton);
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeDisabled();

  await screen.rerender(editableRoles({ revision: 6, hashPrefix: "fedcba98", onValidateDraft }));
  await expect.element(checkButton).toBeEnabled();

  await act(() => firstCheck.resolve({ status: "valid", errors: [] }));

  await expect.element(dialog.getByText("Live now")).not.toBeInTheDocument();
  await expect.element(dialog.getByText("Draft is valid for this scope")).not.toBeInTheDocument();
  await expect.element(checkButton).toBeEnabled();
  await expect.element(strategySelect).toHaveValue("neon-then-codex");

  // A fresh check opens review; a late recheck started before another hash change stays stale.
  await userEvent.click(checkButton);
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  await userEvent.type(dialog.getByRole("textbox", { name: "Reason" }), "Keep review open");

  await screen.rerender(editableRoles({ revision: 6, hashPrefix: "11223344", onValidateDraft }));
  const recheckButton = dialog.getByRole("button", { name: "Re-check plan" });
  await expect.element(recheckButton).toBeEnabled();
  await userEvent.click(recheckButton);
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeDisabled();

  await screen.rerender(editableRoles({ revision: 6, hashPrefix: "55667788", onValidateDraft }));
  await expect.element(recheckButton).toBeEnabled();

  await act(() => recheck.resolve({ status: "valid", errors: [] }));

  await expect.element(dialog.getByText("Draft is valid for this scope")).not.toBeInTheDocument();
  await expect
    .element(
      dialog.getByText("Configuration revision changed. Review the plan again before applying."),
    )
    .toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
  await expect
    .element(dialog.getByRole("textbox", { name: "Reason" }))
    .toHaveValue("Keep review open");
});

it("keeps read-only Reset draft behavior unchanged when clearing feedback and cancelling an in-flight check", async () => {
  await page.viewport(1280, 720);
  const pendingCheck = Promise.withResolvers<RoleRoutingValidateDraftResult>();
  const onValidateDraft = vi
    .fn<(input: RoleRoutingValidateDraftInput) => Promise<RoleRoutingValidateDraftResult>>()
    .mockResolvedValueOnce({ status: "valid", errors: [] })
    .mockImplementationOnce(() => pendingCheck.promise)
    .mockResolvedValueOnce({ status: "valid", errors: [] });

  await using _screen = await render(readOnlyRoles(sampleView, onValidateDraft));
  const dialog = page.getByRole("dialog");
  const validateButton = dialog.getByRole("button", { name: "Validate draft" });

  await userEvent.click(dialog.getByRole("button", { name: "Ordered targets (1–4)" }));
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Target #1 model" }),
    "claude:claude-opus-5-5",
  );
  await userEvent.click(validateButton);
  await expect.element(dialog.getByText("Draft is valid for this scope.")).toBeVisible();

  await userEvent.click(dialog.getByRole("button", { name: "Reset draft" }));
  await expect.element(dialog.getByText("Draft is valid for this scope.")).not.toBeInTheDocument();
  await expect
    .element(dialog.getByRole("combobox", { name: "Draft strategy" }))
    .toHaveValue("role-table");

  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );
  await userEvent.click(validateButton);
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeDisabled();

  await userEvent.click(dialog.getByRole("button", { name: "Reset draft" }));
  await expect.element(validateButton).toBeEnabled();
  await expect
    .element(dialog.getByRole("combobox", { name: "Draft strategy" }))
    .toHaveValue("role-table");

  await act(() => pendingCheck.resolve({ status: "valid", errors: [] }));
  await expect.element(dialog.getByText("Draft is valid for this scope.")).not.toBeInTheDocument();

  await userEvent.click(validateButton);
  await expect.element(dialog.getByText("Draft is valid for this scope.")).toBeVisible();
});

it("keeps Apply disabled when live rules change A to B and back to A until re-checked", async () => {
  await page.viewport(1280, 720);
  const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));

  await using screen = await render(
    editableRoles({ revision: 6, hashPrefix: "abcdef01", onValidateDraft }),
  );
  const dialog = page.getByRole("dialog");
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );
  await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  expect(onValidateDraft).toHaveBeenCalledTimes(1);

  const applyButton = dialog.getByRole("button", { name: "Apply", exact: true });
  await userEvent.type(dialog.getByRole("textbox", { name: "Reason" }), "Require fresh check");
  await expect.element(applyButton).toBeEnabled();

  await screen.rerender(editableRoles({ revision: 6, hashPrefix: "fedcba98", onValidateDraft }));
  await expect
    .element(
      dialog.getByText("Configuration revision changed. Review the plan again before applying."),
    )
    .toBeVisible();
  await expect.element(applyButton).toBeDisabled();

  await screen.rerender(editableRoles({ revision: 6, hashPrefix: "abcdef01", onValidateDraft }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).not.toBeInTheDocument();
  await expect
    .element(
      dialog.getByText("Configuration revision changed. Review the plan again before applying."),
    )
    .toBeVisible();
  await expect.element(applyButton).toBeDisabled();
  expect(onValidateDraft).toHaveBeenCalledTimes(1);

  await userEvent.click(dialog.getByRole("button", { name: "Re-check plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  expect(onValidateDraft).toHaveBeenCalledTimes(2);
  await expect.element(applyButton).toBeEnabled();
});

it("shows the out-of-date notice on a preset-only change while review is open", async () => {
  await page.viewport(1280, 720);
  const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));

  await using screen = await render(
    editableRoles({ revision: 6, hashPrefix: "abcdef01", preset: "current", onValidateDraft }),
  );
  const dialog = page.getByRole("dialog");
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );
  await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();

  const applyButton = dialog.getByRole("button", { name: "Apply", exact: true });
  await userEvent.type(dialog.getByRole("textbox", { name: "Reason" }), "Verify preset");
  await expect.element(applyButton).toBeEnabled();

  await screen.rerender(
    editableRoles({ revision: 6, hashPrefix: "abcdef01", preset: "neon-orch", onValidateDraft }),
  );
  await expect.element(dialog.getByText("Draft is valid for this scope")).not.toBeInTheDocument();
  await expect
    .element(
      dialog.getByText("Configuration revision changed. Review the plan again before applying."),
    )
    .toBeVisible();
  await expect.element(applyButton).toBeDisabled();
  await expect
    .element(dialog.getByRole("textbox", { name: "Reason" }))
    .toHaveValue("Verify preset");

  await userEvent.click(dialog.getByRole("button", { name: "Re-check plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  await expect.element(applyButton).toBeEnabled();
  expect(onValidateDraft).toHaveBeenLastCalledWith({
    scope: "project",
    preset: "neon-orch",
    overrides: { orchestrator: { strategy: "neon-then-codex" } },
  });
});

it("keeps an open review of an untouched draft and re-checks the old candidate after a source change", async () => {
  await page.viewport(1280, 720);
  const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));

  await using screen = await render(
    editableRoles({
      revision: 6,
      hashPrefix: "abcdef01",
      orchestratorRule: { strategy: "role-table" },
      onValidateDraft,
    }),
  );
  const dialog = page.getByRole("dialog");
  await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();

  const applyButton = dialog.getByRole("button", { name: "Apply", exact: true });
  await userEvent.type(dialog.getByRole("textbox", { name: "Reason" }), "Keep role table");
  await expect.element(applyButton).toBeEnabled();

  // Source rule changes even without a validation key change: review stays open and stale.
  await screen.rerender(
    editableRoles({
      revision: 6,
      hashPrefix: "abcdef01",
      orchestratorRule: { strategy: "neon-then-codex" },
      onValidateDraft,
    }),
  );
  await expect.element(dialog.getByText("Draft is valid for this scope")).not.toBeInTheDocument();
  await expect
    .element(
      dialog.getByText("Configuration revision changed. Review the plan again before applying."),
    )
    .toBeVisible();
  await expect.element(applyButton).toBeDisabled();
  await expect
    .element(dialog.getByRole("textbox", { name: "Reason" }))
    .toHaveValue("Keep role table");
  const review = dialog.getByRole("group");
  await expect.element(review.getByText("Neon then Codex")).toBeVisible();
  await expect.element(review.getByText("role table", { exact: true })).toBeVisible();

  await userEvent.click(dialog.getByRole("button", { name: "Re-check plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  await expect.element(applyButton).toBeEnabled();
  expect(onValidateDraft).toHaveBeenLastCalledWith({
    scope: "project",
    preset: "current",
    overrides: { orchestrator: { strategy: "role-table" } },
  });
});

it("ends on Applied with no stale draft when rules refresh while Apply is in flight on an untouched draft", async () => {
  await page.viewport(1280, 720);
  const saveResult = Promise.withResolvers<"saved">();
  const setRole = vi.fn(() => saveResult.promise);
  const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));

  await using screen = await render(
    editableRoles({
      revision: 6,
      hashPrefix: "abcdef01",
      orchestratorRule: { strategy: "role-table" },
      onValidateDraft,
      setRole,
    }),
  );
  const dialog = page.getByRole("dialog");
  await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  await userEvent.type(dialog.getByRole("textbox", { name: "Reason" }), "Confirm live rule");
  await userEvent.click(dialog.getByRole("button", { name: "Apply", exact: true }));
  await expect.element(dialog.getByRole("button", { name: "Applying…" })).toBeDisabled();

  await screen.rerender(
    editableRoles({
      revision: 7,
      hashPrefix: "fedcba98",
      orchestratorRule: { strategy: "neon-then-codex" },
      onValidateDraft,
      setRole,
    }),
  );
  await expect.element(dialog.getByRole("button", { name: "Applying…" })).toBeDisabled();

  await act(() => saveResult.resolve("saved"));

  await expect.element(dialog.getByText("Roles updated", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Revision 7 is live for new work.")).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Done" })).toBeVisible();
  await expect
    .element(
      dialog.getByText("Configuration revision changed. Review the plan again before applying."),
    )
    .not.toBeInTheDocument();
});

it("keeps read-only feedback and a running read-only check across a revision-only refresh", async () => {
  await page.viewport(1280, 720);
  const snapshot = sampleView.snapshot;
  if (snapshot.status !== "available") throw new Error("Expected fixture snapshot");
  const withRevision = (revision: number): RoleRoutingView => ({
    ...sampleView,
    snapshot: { ...snapshot, revision },
  });
  const pendingCheck = Promise.withResolvers<RoleRoutingValidateDraftResult>();
  const validate = vi
    .fn<(input: RoleRoutingValidateDraftInput) => Promise<RoleRoutingValidateDraftResult>>()
    .mockResolvedValueOnce({ status: "valid", errors: [] })
    .mockImplementationOnce(() => pendingCheck.promise);

  await using screen = await render(readOnlyRoles(withRevision(6), validate));
  const dialog = page.getByRole("dialog");
  const validateButton = dialog.getByRole("button", { name: "Validate draft" });

  await userEvent.click(validateButton);
  await expect.element(dialog.getByText("Draft is valid for this scope.")).toBeVisible();

  await screen.rerender(readOnlyRoles(withRevision(7), validate));
  await expect.element(dialog.getByText("Draft is valid for this scope.")).toBeVisible();

  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );
  await userEvent.click(validateButton);
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeDisabled();

  await screen.rerender(readOnlyRoles(withRevision(8), validate));
  await expect.element(dialog.getByRole("button", { name: "Validating…" })).toBeDisabled();

  await act(() => pendingCheck.resolve({ status: "valid", errors: [] }));
  await expect.element(dialog.getByText("Draft is valid for this scope.")).toBeVisible();
  await expect.element(validateButton).toBeEnabled();
});

it("keeps Reason focus and enables Apply when a review transition frame fires before typing", async () => {
  await page.viewport(1280, 720);
  const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));

  await using screen = await render(
    editableRoles({ revision: 6, hashPrefix: "abcdef01", onValidateDraft }),
  );
  const dialog = page.getByRole("dialog");
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );

  const pendingFrames: FrameRequestCallback[] = [];
  using _raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    pendingFrames.push(callback);
    return pendingFrames.length;
  });

  await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();

  const reasonInput = dialog.getByRole("textbox", { name: "Reason" });
  const applyButton = dialog.getByRole("button", { name: "Apply", exact: true });
  (reasonInput.element() as HTMLInputElement).focus();
  // Simulate the delayed frame landing after Reason is focused and before the first keystroke.
  for (const frame of pendingFrames.splice(0)) {
    frame(0);
  }
  expect(document.activeElement).toBe(reasonInput.element());

  await userEvent.keyboard("Require fresh check");
  await expect.element(reasonInput).toHaveValue("Require fresh check");
  await expect.element(applyButton).toBeEnabled();

  // Re-check plan unmounts its own button on success; a pending frame must not steal focus either.
  await screen.rerender(editableRoles({ revision: 6, hashPrefix: "fedcba98", onValidateDraft }));
  await userEvent.click(dialog.getByRole("button", { name: "Re-check plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  (reasonInput.element() as HTMLInputElement).focus();
  for (const frame of pendingFrames.splice(0)) {
    frame(0);
  }
  expect(document.activeElement).toBe(reasonInput.element());
  await expect.element(applyButton).toBeEnabled();
});

it.each([
  ["double Enter", "{Enter}", "{Enter}"],
  ["double Space", " ", " "],
  ["held Enter", "{Enter>3/}", null],
] as const)(
  "never focuses Apply or saves on %s from Re-check plan with a reason present",
  async (_label, firstKey, secondKey) => {
    await page.viewport(1280, 720);
    const setRole = vi.fn(async () => "saved" as const);
    const onValidateDraft = vi.fn(async () => ({ status: "valid" as const, errors: [] }));

    await using screen = await render(
      editableRoles({ revision: 6, hashPrefix: "abcdef01", onValidateDraft, setRole }),
    );
    const dialog = page.getByRole("dialog");
    await userEvent.selectOptions(
      dialog.getByRole("combobox", { name: "Draft strategy" }),
      "neon-then-codex",
    );
    await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
    await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();

    const reasonInput = dialog.getByRole("textbox", { name: "Reason" });
    const applyButton = dialog.getByRole("button", { name: "Apply", exact: true });
    await userEvent.type(reasonInput, "Keep live rules safe");
    await expect.element(applyButton).toBeEnabled();

    await screen.rerender(
      editableRoles({ revision: 6, hashPrefix: "fedcba98", onValidateDraft, setRole }),
    );
    const recheckButton = dialog.getByRole("button", { name: "Re-check plan" });
    await expect.element(recheckButton).toBeEnabled();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(recheckButton.element());

    await userEvent.keyboard(firstKey);
    expect(setRole).toHaveBeenCalledTimes(0);
    await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
    if (secondKey !== null) {
      await userEvent.keyboard(secondKey);
    }

    expect(setRole).toHaveBeenCalledTimes(0);
    const liveNow = dialog.getByRole("region", { name: "Live now" }).element();
    expect(document.activeElement).toBe(liveNow);
    await expect.element(reasonInput).toHaveValue("Keep live rules safe");

    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(reasonInput.element());
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(applyButton.element());
    await userEvent.keyboard("{Enter}");
    await expect.element(dialog.getByText("Roles updated", { exact: true })).toBeVisible();
    expect(setRole).toHaveBeenCalledTimes(1);
  },
);

it("keeps kept Reason safe and requires deliberate Tab to Apply on draft-to-review", async () => {
  await page.viewport(1280, 720);
  const setRole = vi.fn(async () => "saved" as const);
  let nextValidation: RoleRoutingValidateDraftResult | null = { status: "valid", errors: [] };
  const onValidateDraft = vi.fn(async () => nextValidation);

  await using screen = await render(
    editableRoles({ revision: 6, hashPrefix: "abcdef01", onValidateDraft, setRole }),
  );
  const dialog = page.getByRole("dialog");
  await userEvent.selectOptions(
    dialog.getByRole("combobox", { name: "Draft strategy" }),
    "neon-then-codex",
  );
  await userEvent.click(dialog.getByRole("button", { name: "Check draft and review plan" }));
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();

  await userEvent.type(dialog.getByRole("textbox", { name: "Reason" }), "Keep review reason");

  for (const [firstKey, secondKey] of [
    ["{Enter}", "{Enter}"],
    [" ", " "],
    ["{Enter>3/}", null],
  ] as const) {
    await userEvent.click(dialog.getByRole("button", { name: "Back" }));
    const checkButton = dialog.getByRole("button", { name: "Check draft and review plan" });
    await expect.element(checkButton).toBeEnabled();
    (checkButton.element() as HTMLButtonElement).focus();

    await userEvent.keyboard(firstKey);
    expect(setRole).toHaveBeenCalledTimes(0);
    await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
    if (secondKey !== null) {
      await userEvent.keyboard(secondKey);
    }

    expect(setRole).toHaveBeenCalledTimes(0);
    expect(document.activeElement).toBe(dialog.getByRole("region", { name: "Live now" }).element());
    await expect
      .element(dialog.getByRole("textbox", { name: "Reason" }))
      .toHaveValue("Keep review reason");
  }

  // A failed re-check with a reason present keeps Apply disabled and never saves.
  await screen.rerender(
    editableRoles({ revision: 6, hashPrefix: "fedcba98", onValidateDraft, setRole }),
  );
  nextValidation = null;
  const recheckButton = dialog.getByRole("button", { name: "Re-check plan" });
  (recheckButton.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(dialog.getByText("Could not validate draft on this environment."))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(setRole).toHaveBeenCalledTimes(0);
  await expect.element(dialog.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
  await expect
    .element(dialog.getByRole("textbox", { name: "Reason" }))
    .toHaveValue("Keep review reason");

  // Mouse re-check focuses Live now without drawing a focus ring.
  nextValidation = { status: "valid", errors: [] };
  await userEvent.click(recheckButton);
  await expect.element(dialog.getByText("Draft is valid for this scope")).toBeVisible();
  const liveNow = dialog.getByRole("region", { name: "Live now" }).element();
  expect(document.activeElement).toBe(liveNow);
  expect(getComputedStyle(liveNow).outlineStyle).toBe("none");

  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(dialog.getByRole("textbox", { name: "Reason" }).element());
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(
    dialog.getByRole("button", { name: "Apply", exact: true }).element(),
  );
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog.getByText("Roles updated", { exact: true })).toBeVisible();
  expect(setRole).toHaveBeenCalledTimes(1);
});
