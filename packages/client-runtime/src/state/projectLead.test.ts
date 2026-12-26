import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { applyClaudePromptEffortPrefix } from "@t3tools/shared/model";
import { describe, expect, it, vi } from "vite-plus/test";

import { presentThreadShell, type EnvironmentProject } from "./models.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  appendLeadMessageReference,
  directMessageForSubmission,
  formatLeadRoutedMessage,
  getProjectLeadUnlockToken,
  isExplicitDirectMessage,
  isDeskProject,
  isProjectLeadSchedulesHolder,
  isProjectLeadUnlocked,
  isProjectLeadWorker,
  prefixDirectMessage,
  projectLeadThreadKey,
  resolveProjectLead,
  resolveWorkerLead,
  resolveWorkerLeadState,
  resolveWorkerSendRoute,
  setProjectLeadUnlocked,
  subscribeProjectLeadUnlocks,
  workerDelegationParentRef,
} from "./projectLead.ts";

import { buildThreadListItems, buildThreadListRowItems } from "./threadList.ts";

const envId = EnvironmentId.make("env-local");
const remoteEnvId = EnvironmentId.make("env-remote");

function makeShell(
  overrides: Partial<typeof v2ThreadShell> & { readonly environmentId?: EnvironmentId } = {},
) {
  const { environmentId = envId, ...shellOverrides } = overrides;
  return presentThreadShell(environmentId, {
    ...v2ThreadShell,
    ...shellOverrides,
  });
}

const lead = makeShell({
  id: ThreadId.make("lead"),
  title: "Server PM",
  createdBy: "user",
});

const project: EnvironmentProject = {
  ...v2Project,
  environmentId: envId,
  leadThreadId: lead.id,
};

describe("projectLead", () => {
  it.each([
    ["  dEsK ", "/workspace", true],
    ["Dispatch", "/workspace/uit-desk/", true],
    ["Dispatch", String.raw`C:\work\uit-desk`, true],
    ["Desk Notes", "/workspace/uit-desk/notes", false],
  ])(
    "recognizes the Desk project title or workspace basename (%s, %s)",
    (title, workspaceRoot, expected) => {
      expect(isDeskProject({ title, workspaceRoot })).toBe(expected);
    },
  );

  it("keeps the configured Desk thread first through pin changes and lead rotation", () => {
    const deskProject = {
      ...project,
      id: ProjectId.make("desk-project"),
      title: "Desk",
    };
    const oldDesk = {
      ...lead,
      id: ThreadId.make("old-desk"),
      projectId: deskProject.id,
      pinnedAt: null,
    };
    const newDesk = { ...oldDesk, id: ThreadId.make("new-desk") };
    const pinned = {
      ...lead,
      id: ThreadId.make("pinned"),
      pinnedAt: "2026-11-30T18:00:00.000Z",
      pinOrderKey: "a",
    };
    const render = (desk: typeof oldDesk) => {
      const layout = buildThreadListItems({
        threads: [pinned, lead, newDesk, oldDesk],
        projects: [project, { ...deskProject, leadThreadId: desk.id }],
        environmentId: envId,
        searchQuery: "",
        now: "2026-11-30T19:12:00.000Z",
      });
      return buildThreadListRowItems({
        items: layout.items,
        pendingTasks: [],
        showPinnedSections: true,
      }).map((row) => (row.type === "list-thread" ? row.item.thread.id : row.key));
    };
    expect(render(oldDesk)).toEqual([oldDesk.id, lead.id, "list-pinned", pinned.id, newDesk.id]);
    expect(render(newDesk)).toEqual([newDesk.id, lead.id, "list-pinned", pinned.id, oldDesk.id]);
  });

  it("carries createdBy onto presented thread shells", () => {
    expect(makeShell({ createdBy: "user" }).createdBy).toBe("user");
    expect(makeShell({ createdBy: "agent" }).createdBy).toBe("agent");
  });

  it("resolves only an open, unarchived lead in the same environment", () => {
    expect(resolveProjectLead(project, [lead])).toBe(lead);
    expect(resolveProjectLead({ ...project, id: ProjectId.make("member") }, [lead])).toBe(lead);
    expect(resolveProjectLead({ ...project, leadThreadId: null }, [lead])).toBeUndefined();
    expect(
      resolveProjectLead(project, [{ ...lead, archivedAt: "2026-06-20T01:00:00.000Z" }]),
    ).toBeUndefined();
    expect(
      resolveProjectLead(project, [{ ...lead, deletedAt: "2026-06-20T01:00:00.000Z" }]),
    ).toBeUndefined();
    expect(resolveProjectLead(project, [{ ...lead, environmentId: remoteEnvId }])).toBeUndefined();
  });

  it("identifies <Short> schedules holders case-insensitively from PM titles", () => {
    expect(isProjectLeadSchedulesHolder("Server PM", "Server schedules")).toBe(true);
    expect(isProjectLeadSchedulesHolder("  Server PM ", "  server schedules  ")).toBe(true);
    expect(isProjectLeadSchedulesHolder("Server PM", "Server · audit backups")).toBe(false);
    expect(isProjectLeadSchedulesHolder("Router lead", "Router schedules")).toBe(false);
  });

  it("recognizes only delegated workers of the lead", () => {
    const delegatedSameEnv = makeShell({
      id: ThreadId.make("worker-delegated"),
      title: "Server · fix cache",
      createdBy: "agent",
      delegatedFrom: { environmentId: envId, threadId: lead.id, title: lead.title },
    });
    const delegatedCrossEnv = makeShell({
      environmentId: remoteEnvId,
      id: ThreadId.make("worker-remote"),
      projectId: ProjectId.make("remote-proj"),
      title: "Server · remote task",
      createdBy: "agent",
      delegatedFrom: { environmentId: envId, threadId: lead.id, title: lead.title },
    });
    const localSubagent = makeShell({
      id: ThreadId.make("worker-subagent"),
      title: "Server · audit",
      createdBy: "agent",
      lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "subagent" },
    });
    const humanThread = makeShell({
      id: ThreadId.make("human"),
      title: "Disk usage question",
      createdBy: "user",
    });
    const schedulesHolder = makeShell({
      id: ThreadId.make("holder"),
      title: "Server schedules",
      createdBy: "agent",
    });
    const delegatedHolder = makeShell({
      id: ThreadId.make("delegated-holder"),
      title: "Server schedules",
      createdBy: "agent",
      delegatedFrom: { environmentId: envId, threadId: lead.id, title: lead.title },
    });
    const unlinkedAgentThread = makeShell({
      id: ThreadId.make("agent-other"),
      title: "Standalone agent run",
      createdBy: "agent",
    });
    const otherParentWorker = makeShell({
      id: ThreadId.make("other-worker"),
      title: "Worker of human thread",
      createdBy: "agent",
      delegatedFrom: { environmentId: envId, threadId: humanThread.id, title: humanThread.title },
    });
    const leadFork = makeShell({
      id: ThreadId.make("lead-fork"),
      title: "Fork of PM",
      createdBy: "user",
      lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "fork" },
    });
    const leadSideChat = makeShell({
      id: ThreadId.make("lead-side-chat"),
      title: "Side chat",
      createdBy: "user",
      lineage: {
        rootThreadId: lead.id,
        parentThreadId: lead.id,
        relationshipToParent: "fork",
        sideChat: true,
      },
    });
    const archivedWorker = {
      ...localSubagent,
      id: ThreadId.make("archived-worker"),
      archivedAt: "2026-06-20T01:00:00.000Z",
    };
    const deletedWorker = {
      ...localSubagent,
      id: ThreadId.make("deleted-worker"),
      deletedAt: "2026-06-20T01:00:00.000Z",
    };
    const remoteSubagentSameId = makeShell({
      environmentId: remoteEnvId,
      id: ThreadId.make("remote-subagent"),
      createdBy: "agent",
      lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "subagent" },
    });

    expect(isProjectLeadWorker(lead, delegatedSameEnv)).toBe(true);
    expect(isProjectLeadWorker(lead, delegatedCrossEnv)).toBe(true);
    expect(isProjectLeadWorker(lead, localSubagent)).toBe(true);

    expect(isProjectLeadWorker(lead, lead)).toBe(false);
    expect(isProjectLeadWorker(lead, humanThread)).toBe(false);
    expect(isProjectLeadWorker(lead, schedulesHolder)).toBe(false);
    expect(isProjectLeadWorker(lead, delegatedHolder)).toBe(false);
    expect(isProjectLeadWorker(lead, unlinkedAgentThread)).toBe(false);
    expect(isProjectLeadWorker(lead, otherParentWorker)).toBe(false);
    expect(isProjectLeadWorker(lead, leadFork)).toBe(false);
    expect(isProjectLeadWorker(lead, leadSideChat)).toBe(false);
    expect(isProjectLeadWorker(lead, archivedWorker)).toBe(false);
    expect(isProjectLeadWorker(lead, deletedWorker)).toBe(false);
    expect(isProjectLeadWorker(lead, remoteSubagentSameId)).toBe(false);
  });

  it("resolves delegation parent refs and worker leads cleanly", () => {
    const delegated = makeShell({
      environmentId: remoteEnvId,
      id: ThreadId.make("delegated"),
      delegatedFrom: { environmentId: envId, threadId: lead.id, title: lead.title },
    });
    const subagent = makeShell({
      id: ThreadId.make("subagent"),
      lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "subagent" },
    });
    const human = makeShell({ id: ThreadId.make("human"), createdBy: "user" });
    const holder = makeShell({
      id: ThreadId.make("holder"),
      title: "Server schedules",
      createdBy: "agent",
    });

    expect(workerDelegationParentRef(null)).toBeNull();
    expect(workerDelegationParentRef(delegated)).toEqual({
      environmentId: envId,
      threadId: lead.id,
    });
    expect(workerDelegationParentRef(subagent)).toEqual({
      environmentId: envId,
      threadId: lead.id,
    });
    expect(workerDelegationParentRef(human)).toBeNull();

    expect(resolveWorkerLead(project, lead, delegated)).toBe(lead);
    expect(resolveWorkerLead(project, lead, subagent)).toBe(lead);
    expect(resolveWorkerLead(project, lead, human)).toBeNull();
    expect(resolveWorkerLead(project, lead, holder)).toBeNull();
    const member = { ...project, id: ProjectId.make("member") };
    expect(resolveWorkerLeadState([member], lead, delegated)).toEqual({ status: "none" });
    expect(resolveWorkerLeadState([member, project], lead, delegated)).toEqual({
      status: "live",
      lead,
    });
    expect(resolveWorkerLead({ ...project, leadThreadId: null }, lead, subagent)).toBeNull();
    expect(resolveWorkerLeadState([project], lead, delegated)).toEqual({ status: "live", lead });
    expect(resolveWorkerLeadState([project], null, delegated)).toEqual({
      status: "unavailable",
      leadRef: { environmentId: envId, threadId: lead.id },
      title: lead.title,
    });
    expect(
      resolveWorkerLeadState(
        [project],
        { ...lead, deletedAt: "2026-06-20T01:00:00.000Z" },
        subagent,
      ),
    ).toEqual({
      status: "unavailable",
      leadRef: { environmentId: envId, threadId: lead.id },
      title: lead.title,
    });
    expect(
      resolveWorkerLeadState(
        [project],
        { ...lead, archivedAt: "2026-06-20T01:00:00.000Z" },
        delegated,
      ),
    ).toEqual({
      status: "unavailable",
      leadRef: { environmentId: envId, threadId: lead.id },
      title: lead.title,
    });
    expect(resolveWorkerLeadState([project], null, holder)).toEqual({ status: "none" });
    expect(resolveWorkerLeadState([{ ...project, leadThreadId: null }], null, delegated)).toEqual({
      status: "none",
    });
    expect(projectLeadThreadKey(lead)).toBe(`${envId}:${lead.id}`);
  });

  it("blocks ordinary sends until the delegation parent's environment projects are available", () => {
    const worker = makeShell({
      environmentId: remoteEnvId,
      delegatedFrom: { environmentId: envId, threadId: lead.id, title: lead.title },
    });
    const localProjects = [{ ...project, environmentId: remoteEnvId }];
    const leadState = resolveWorkerLeadState(localProjects, null, worker);
    expect(leadState).toEqual({
      status: "unavailable",
      leadRef: { environmentId: envId, threadId: lead.id },
      title: lead.title,
    });
    const route = (text: string) =>
      resolveWorkerSendRoute({
        text,
        workerKey: projectLeadThreadKey(worker),
        workerReference: "worker",
        leadStatus: leadState.status,
        directPermission: undefined,
      });
    expect(route("status")).toEqual({ target: "blocked", reason: "lead_unavailable" });
    expect(route("!direct status")).toEqual({ target: "worker", text: "!direct status" });
    expect(resolveWorkerLeadState([...localProjects, project], lead, worker)).toEqual({
      status: "live",
      lead,
    });
    expect(
      resolveWorkerLeadState([...localProjects, { ...project, leadThreadId: null }], lead, worker),
    ).toEqual({
      status: "none",
    });
  });

  it("formats lead reference prefill prompts and lead-routed submissions", () => {
    expect(appendLeadMessageReference("", "[worker](link)")).toBe("Re: [worker](link)\n");
    expect(appendLeadMessageReference("Existing draft", "[worker](link)")).toBe(
      "Existing draft\n\nRe: [worker](link)\n",
    );
    expect(formatLeadRoutedMessage("[worker](link)", "check status")).toBe(
      "Re: [worker](link)\ncheck status",
    );
    expect(formatLeadRoutedMessage("[worker](link)", "Re: [worker](link)\ncheck status")).toBe(
      "Re: [worker](link)\ncheck status",
    );
    expect(formatLeadRoutedMessage("[worker](link)", "   ")).toBe("Re: [worker](link)");
  });

  it("routes locked, blocked, !direct, and unlocked worker sends accurately", () => {
    const key = "env-local:worker-routing";
    const ref = "[worker](t3-thread://v2/env-local/worker)";
    try {
      expect(isExplicitDirectMessage("!direct hello")).toBe(true);
      expect(isExplicitDirectMessage("  !direct\nhello")).toBe(true);
      expect(isExplicitDirectMessage("!directive hello")).toBe(false);

      expect(
        resolveWorkerSendRoute({
          text: "check status",
          workerText: "Ultrathink:\ncheck status",
          workerKey: key,
          workerReference: ref,
          leadStatus: "live",
          directPermission: undefined,
        }),
      ).toEqual({
        target: "lead",
        text: `Re: ${ref}\ncheck status`,
      });

      expect(
        resolveWorkerSendRoute({
          text: "check status",
          workerKey: key,
          workerReference: ref,
          leadStatus: "unavailable",
          directPermission: undefined,
        }),
      ).toEqual({
        target: "blocked",
        reason: "lead_unavailable",
      });

      expect(
        resolveWorkerSendRoute({
          text: "!direct check unavailable",
          workerKey: key,
          workerReference: ref,
          leadStatus: "unavailable",
          directPermission: undefined,
        }),
      ).toEqual({
        target: "worker",
        text: "!direct check unavailable",
      });

      expect(
        resolveWorkerSendRoute({
          text: "check status",
          workerKey: key,
          workerReference: ref,
          leadStatus: "none",
          directPermission: undefined,
        }),
      ).toEqual({
        target: "worker",
        text: "check status",
      });

      setProjectLeadUnlocked(key, true);
      const token = getProjectLeadUnlockToken(key);
      expect(
        resolveWorkerSendRoute({
          text: "check status",
          workerKey: key,
          workerReference: ref,
          leadStatus: "unavailable",
          directPermission: token,
        }),
      ).toEqual({
        target: "worker",
        text: "!direct check status",
      });

      expect(
        resolveWorkerSendRoute({
          text: "check status",
          workerText: "Ultrathink:\ncheck status",
          workerKey: key,
          workerReference: ref,
          leadStatus: "live",
          directPermission: token,
        }),
      ).toEqual({
        target: "worker",
        text: "!direct Ultrathink:\ncheck status",
      });

      expect(
        resolveWorkerSendRoute({
          text: "/cost",
          workerKey: key,
          workerReference: ref,
          leadStatus: "live",
          directPermission: token,
        }),
      ).toEqual({
        target: "worker",
        text: "/cost",
      });

      expect(
        resolveWorkerSendRoute({
          text: "",
          workerText: "",
          workerKey: key,
          workerReference: ref,
          leadStatus: "live",
          directPermission: token,
        }),
      ).toEqual({
        target: "worker",
        text: "",
      });

      setProjectLeadUnlocked(key, false);
      expect(
        resolveWorkerSendRoute({
          text: "late dictation",
          workerKey: key,
          workerReference: ref,
          leadStatus: "live",
          directPermission: token,
        }),
      ).toEqual({
        target: "lead",
        text: `Re: ${ref}\nlate dictation`,
      });

      setProjectLeadUnlocked(key, true);
      expect(
        resolveWorkerSendRoute({
          text: "stale token dictation",
          workerKey: key,
          workerReference: ref,
          leadStatus: "live",
          directPermission: token,
        }),
      ).toEqual({
        target: "lead",
        text: `Re: ${ref}\nstale token dictation`,
      });
      expect(
        resolveWorkerSendRoute({
          text: "  !direct\ncheck status",
          workerKey: key,
          workerReference: ref,
          leadStatus: "live",
          directPermission: undefined,
        }),
      ).toEqual({
        target: "worker",
        text: "!direct\ncheck status",
      });

      expect(
        resolveWorkerSendRoute({
          text: "!directive check status",
          workerKey: key,
          workerReference: ref,
          leadStatus: "live",
          directPermission: undefined,
        }),
      ).toEqual({
        target: "lead",
        text: `Re: ${ref}\n!directive check status`,
      });
    } finally {
      setProjectLeadUnlocked(key, false);
    }
  });

  it("tracks per-thread unlocks with token invalidation and !direct formatting", () => {
    const key = "env-local:worker-direct";
    const listener = vi.fn();
    const unsubscribe = subscribeProjectLeadUnlocks(listener);
    try {
      expect(isProjectLeadUnlocked(key)).toBe(false);
      expect(getProjectLeadUnlockToken(key)).toBeUndefined();

      setProjectLeadUnlocked(key, false);
      expect(listener).not.toHaveBeenCalled();

      setProjectLeadUnlocked(key, true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(isProjectLeadUnlocked(key)).toBe(true);
      const token = getProjectLeadUnlockToken(key);
      expect(token).toBeTypeOf("symbol");

      expect(prefixDirectMessage("hello")).toBe("!direct hello");
      expect(prefixDirectMessage("!directive")).toBe("!direct !directive");
      expect(prefixDirectMessage("!direct")).toBe("!direct");
      expect(prefixDirectMessage("!direct hello")).toBe("!direct hello");

      expect(directMessageForSubmission("hello", key, token)).toBe("!direct hello");
      expect(directMessageForSubmission("/cost", key, token)).toBe("/cost");
      expect(
        directMessageForSubmission(
          applyClaudePromptEffortPrefix("hello", "ultrathink"),
          key,
          token,
        ),
      ).toBe("!direct Ultrathink:\nhello");
      expect(directMessageForSubmission("hello", "other-worker", token)).toBe("hello");

      setProjectLeadUnlocked(key, false);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(isProjectLeadUnlocked(key)).toBe(false);
      expect(directMessageForSubmission("hello", key, token)).toBe("hello");

      setProjectLeadUnlocked(key, true);
      expect(directMessageForSubmission("hello", key, token)).toBe("hello");
    } finally {
      setProjectLeadUnlocked(key, false);
      unsubscribe();
    }
  });
});
