// oxlint-disable effecttsgo/node-builtin-import -- The fixture exercises filesystem identity and Unix modes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";

import { readDeskAdmission } from "./DeskAdmission.ts";

it("requires independently re-read, strict, owner-only toggle files and allows a 0644 pilot", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desk-admission-"));
  const parent = NodePath.join(directory, ".config", "uit-agent");
  const toggles = NodePath.join(parent, "review-redesign.json");
  const pilot = NodePath.join(parent, "project-lead-pilot.json");
  try {
    NodeFS.mkdirSync(parent, { recursive: true });
    NodeFS.chmodSync(NodePath.join(directory, ".config"), 0o700);
    NodeFS.chmodSync(parent, 0o700);
    NodeFS.writeFileSync(toggles, '{"desk_routing":"on","desk_pm_cards":"on"}', { mode: 0o600 });
    NodeFS.writeFileSync(
      pilot,
      '{"schema":1,"pilotProjects":{"project":{"deskEnabled":true,"deskCardCentralization":{"questions":true,"approvals":false,"secrets":false}}}}',
      { mode: 0o644 },
    );
    NodeFS.chmodSync(pilot, 0o644);
    const snapshot = readDeskAdmission(directory);
    expect(snapshot?.ownerGeneration("environment", "project", "lead")).toMatch(/^[a-f0-9]{32}$/);
    expect(snapshot?.allows("project", "user_input")).toBe(true);
    expect(snapshot?.allows("project", "secret_request")).toBe(false);

    NodeFS.writeFileSync(
      toggles,
      '{"future_toggle":"anything","desk_routing":"on","desk_pm_cards":"on"}',
    );
    const withUnknown = readDeskAdmission(directory);
    expect(withUnknown?.nativeCardsEnabled).toBe(true);
    expect(withUnknown?.allows("project", "user_input")).toBe(true);

    NodeFS.writeFileSync(toggles, '{"desk_routing":"yes","desk_pm_cards":"on"}');
    expect(readDeskAdmission(directory)).toBeNull();

    NodeFS.chmodSync(toggles, 0o644);
    expect(readDeskAdmission(directory)).toBeNull();
    NodeFS.chmodSync(toggles, 0o600);
    NodeFS.writeFileSync(toggles, '{"desk_routing":"off","desk_routing":"on"}');
    expect(readDeskAdmission(directory)).toBeNull();
    NodeFS.rmSync(toggles);
    NodeFS.symlinkSync(pilot, toggles);
    expect(readDeskAdmission(directory)).toBeNull();
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
