import * as HostProcess from "@t3tools/shared/HostProcess";
// oxlint-disable effecttsgo/node-builtin-import -- Checked opens require O_NOFOLLOW and descriptor-relative paths.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { DeskReservation } from "@t3tools/contracts/desk";
import * as Effect from "effect/Effect";

import { deskSha256, parseDeskJson } from "./DeskJson.ts";

const knownToggles = new Set([
  "turn_order",
  "cheap_ladders",
  "area_prefilter",
  "delta_recheck",
  "neon_lead_claims",
  "desk_routing",
  "desk_intake",
  "desk_pm_lifecycle",
  "router_lite",
  "desk_pm_cards",
  "desk_pm_approvals",
  "desk_pm_secrets",
]);
const warnedUnknownToggles = new Set<string>();

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const identity = (stat: NodeFS.BigIntStats) =>
  `[${stat.dev}, ${stat.ino}, ${stat.size}, ${stat.mtimeNs}, ${stat.ctimeNs}]`;

function readFile(path: string, maxSize: number, modes: ReadonlyArray<bigint>, uid: bigint) {
  const fd = NodeFS.openSync(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = NodeFS.fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.uid !== uid ||
      !modes.includes(stat.mode & 0o7777n) ||
      stat.size > maxSize
    )
      throw new Error("Unsafe Desk configuration file.");
    const raw = Buffer.alloc(Number(stat.size) + 1);
    let read = 0;
    while (read < raw.length) {
      const count = NodeFS.readSync(fd, raw, read, raw.length - read, null);
      if (count === 0) break;
      read += count;
    }
    if (BigInt(read) !== stat.size) throw new Error("Desk configuration changed while reading.");
    return { data: parseDeskJson(raw.subarray(0, read)), identity: identity(stat) };
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function readDeskAdmission(home: string) {
  const serviceUid = process.getuid?.();
  if (serviceUid === undefined || !NodeFS.constants.O_NOFOLLOW || !NodeFS.constants.O_NONBLOCK)
    return null;
  const uid = BigInt(serviceUid);
  const dirs: Array<{ path: string; fd: number; stat: NodeFS.BigIntStats }> = [];
  try {
    let directory = home;
    for (const name of [".config", "uit-agent"]) {
      const path = NodePath.join(directory, name);
      const fd = NodeFS.openSync(
        path,
        NodeFS.constants.O_RDONLY |
          NodeFS.constants.O_DIRECTORY |
          NodeFS.constants.O_NOFOLLOW |
          NodeFS.constants.O_NONBLOCK,
      );
      const stat = NodeFS.fstatSync(fd, { bigint: true });
      dirs.push({ path, fd, stat });
      if (stat.uid !== uid || (stat.mode & 0o022n) !== 0n) return null;
      directory = HostProcess.Platform.defaultValue() === "linux" ? `/proc/self/fd/${fd}` : path;
    }

    const togglePath = NodePath.join(directory, "review-redesign.json");
    const pilotPath = NodePath.join(directory, "project-lead-pilot.json");
    const toggles = readFile(togglePath, 64 * 1024, [0o600n], uid);
    const pilot = readFile(pilotPath, 1024 * 1024, [0o600n, 0o644n], uid);
    for (const entry of dirs) {
      const current = NodeFS.lstatSync(entry.path, { bigint: true });
      if (!current.isDirectory() || identity(current) !== identity(entry.stat)) return null;
    }
    if (
      identity(NodeFS.lstatSync(pilotPath, { bigint: true })) !== pilot.identity ||
      identity(NodeFS.lstatSync(togglePath, { bigint: true })) !== toggles.identity
    )
      return null;

    const flags = toggles.data;
    for (const key of Object.keys(flags)) {
      if (!knownToggles.has(key) && !warnedUnknownToggles.has(key)) {
        warnedUnknownToggles.add(key);
        Effect.runSync(Effect.logWarning(`Unknown Desk toggle: ${JSON.stringify(key)}`));
      }
    }
    const projects = pilot.data.pilotProjects;
    const general = pilot.data.generalProjects;
    if (
      Object.entries(flags).some(
        ([key, value]) => knownToggles.has(key) && value !== "on" && value !== "off",
      ) ||
      pilot.data.schema !== 1 ||
      !object(projects) ||
      (general !== undefined && (!object(general) || !Object.values(general).every(object)))
    ) {
      return null;
    }
    for (const [project, record] of Object.entries(projects)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9:._%-]{0,199}$/.test(project) || !object(record)) return null;
      if (record.deskCardCentralization !== undefined) {
        const settings = record.deskCardCentralization;
        if (
          !object(settings) ||
          Object.keys(settings).length !== 3 ||
          !["questions", "approvals", "secrets"].every((key) => typeof settings[key] === "boolean")
        ) {
          return null;
        }
      }
    }

    const projectRecord = (project: string) => {
      if (!Object.hasOwn(projects, project)) return null;
      const record = projects[project];
      return object(record) ? record : null;
    };
    return {
      hasProject: (project: string) => Object.hasOwn(projects, project),
      nativeCardsEnabled: flags.desk_routing === "on" && flags.desk_pm_cards === "on",
      canRecover:
        flags.desk_pm_cards === "on" ||
        flags.desk_pm_approvals === "on" ||
        flags.desk_pm_secrets === "on",
      allows(project: string, kind: DeskReservation["cardKind"]) {
        const record = projectRecord(project);
        const secret = kind === "secret_request";
        const opts = record?.deskCardCentralization;
        return (
          flags.desk_routing === "on" &&
          record?.deskEnabled === true &&
          flags[secret ? "desk_pm_secrets" : "desk_pm_cards"] === "on" &&
          object(opts) &&
          opts[secret ? "secrets" : "questions"] === true
        );
      },
      ownerGeneration(environment: string, project: string, lead: string) {
        if (flags.desk_routing !== "on" || projectRecord(project)?.deskEnabled !== true)
          return null;
        // Router's generation includes Python's default JSON spacing and nanosecond file identities.
        const gate = deskSha256(
          `[${JSON.stringify(project)}, ${toggles.identity}, ${pilot.identity}]`,
        ).slice(0, 32);
        return deskSha256(
          `[${JSON.stringify(environment)}, ${JSON.stringify(project)}, ${JSON.stringify(lead)}, "${gate}"]\n`,
        ).slice(0, 32);
      },
    };
  } catch {
    return null;
  } finally {
    for (const { fd } of dirs.reverse()) NodeFS.closeSync(fd);
  }
}
