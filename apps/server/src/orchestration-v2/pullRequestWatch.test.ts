import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type PullRequestCheck, PullRequestComment } from "@t3tools/contracts/pullRequest";
import { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import { assert, describe, it } from "@effect/vitest";
import { offerablePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";
import * as Schema from "effect/Schema";

import {
  type FastWakeDetail,
  PULL_REQUEST_WATCH_WAKE_LIMIT,
  evaluatePullRequestWatch as evaluate,
  evaluatePullRequestWatchFastWake,
  pullRequestWatchMessage,
} from "./pullRequestWatch.ts";

// These cases read the head once or at one moment, so the no-checks notice never comes due.
const evaluatePullRequestWatch = (
  ...args: Parameters<typeof evaluate> extends [...infer Head, number] ? Head : never
) => evaluate(...args, 0);

const STARTED = "2026-10-02T12:00:00.000Z";

const watch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: STARTED,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  ...overrides,
});

const run = (id: number) => `https://github.com/o/r/actions/runs/${id}`;

const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: `https://ci.example/${name}`,
});

type Detail = Parameters<typeof evaluatePullRequestWatch>[1];

const capabilities = (checksAlwaysReport: boolean): Detail["capabilities"] => ({
  diff: true,
  comment: true,
  actions: [],
  mergeMethods: [],
  search: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  checksAlwaysReport,
});

const detail = (overrides: Partial<Detail> = {}): Detail => ({
  capabilities: capabilities(true),
  headSha: "aaaaaaaaaa",
  checks: [check("lint", "success"), check("test", "pending")],
  mergeability: "mergeable",
  viewer: "agent-user",
  author: { login: "agent-user", name: null, avatarUrl: null },
  ...overrides,
});

const remark = (
  login: string,
  createdAt: string,
  body = "Please rename this.",
): PullRequestComment => ({
  id: `${login}-${createdAt}`,
  kind: "review-comment",
  author: { login, name: null, avatarUrl: null },
  body,
  createdAt,
  url: `https://github.com/o/r/pull/1#${login}`,
  path: "src/index.ts",
  reviewState: null,
});

const noRemarks: ReadonlyArray<PullRequestComment> = [];

const codeRabbitReply = (status: string, action = "Action performed") =>
  `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated reply by CodeRabbit -->
<!-- CodeRabbit review command invocation: test -->
<details>
<summary>${action}</summary>
<dl>
<dd>
<br>

${status}

> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.

</dd>
</dl>
</details>`;

describe("evaluatePullRequestWatch", () => {
  it("reports completion of a legacy watch whose required checks passed early", () => {
    const legacy = watch({
      headSha: "aaaaaaaaaa",
      passed: true,
      passedChecks: ["lint"],
      checksPending: true,
    });
    const done = detail({ checks: [check("lint", "success"), check("test", "success")] });
    assert.deepEqual(
      evaluatePullRequestWatch(legacy, done, noRemarks).changes.map((change) => change.kind),
      ["checks-passed"],
    );
  });

  it("reports a new failure after an earlier failure and a pass after a rerun", () => {
    const at = (checks: PullRequestCheck[]) => detail({ checks });
    const green = at([check("lint", "success")]);
    const passed = evaluatePullRequestWatch(watch(), green, noRemarks);
    const failed = evaluatePullRequestWatch(passed.next, at([check("lint", "failure")]), noRemarks);
    const pending = evaluatePullRequestWatch(
      failed.next,
      at([check("lint", "pending")]),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(pending.next, green, noRemarks).changes.map((c) => c.kind),
      ["checks-passed"],
    );
    const extra = evaluatePullRequestWatch(
      failed.next,
      at([check("lint", "failure"), check("test", "failure")]),
      noRemarks,
    );
    assert.deepEqual(
      extra.changes.map((c) => c.kind),
      ["checks-finished"],
    );
  });

  it("does not report an existing conflict again just because the head changed", () => {
    const conflict = detail({ mergeability: "conflicting" });
    const first = evaluatePullRequestWatch(watch(), conflict, noRemarks);
    const pushed = evaluatePullRequestWatch(
      first.next,
      { ...conflict, headSha: "bbbbbbbbbb" },
      noRemarks,
    );
    assert.deepEqual(pushed.changes, []);
  });

  it("does not announce approval holds or an empty check list", () => {
    const awaiting = detail({ checks: [check("deploy", "action-required")] });
    const hold = evaluatePullRequestWatch(watch(), awaiting, noRemarks);
    assert.deepEqual(hold.changes, []);
    const initial = evaluate(
      watch({ awaitingBaseline: "all" }),
      detail({ checks: [] }),
      noRemarks,
      Date.parse(STARTED),
    );
    const expired = evaluate(
      initial.next,
      detail({ checks: [] }),
      noRemarks,
      Date.parse(STARTED) + 16 * 60_000,
    );
    assert.deepEqual(expired.changes, []);
  });

  it("reports only distinct complete check outcomes for each head", () => {
    const pending = detail({ checks: [check("lint", "failure"), check("test", "pending")] });
    const first = evaluatePullRequestWatch(watch(), pending, noRemarks);
    assert.deepEqual(first.changes, []);
    const failed = detail({ checks: [check("lint", "failure"), check("test", "success")] });
    const done = evaluatePullRequestWatch(first.next, failed, noRemarks);
    assert.deepEqual(
      done.changes.map((change) => change.kind),
      ["checks-finished"],
    );
    assert.deepEqual(evaluatePullRequestWatch(done.next, failed, noRemarks).changes, []);
    const rerun = evaluatePullRequestWatch(
      done.next,
      detail({ checks: [check("lint", "pending"), check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(rerun.changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(rerun.next, failed, noRemarks).changes.map((c) => c.kind),
      ["checks-finished"],
    );
    const green = detail({ checks: [check("lint", "success"), check("test", "success")] });
    const passed = evaluatePullRequestWatch(rerun.next, green, noRemarks);
    assert.deepEqual(
      passed.changes.map((change) => change.kind),
      ["checks-passed"],
    );
    const pushed = evaluatePullRequestWatch(
      passed.next,
      { ...pending, headSha: "bbbbbbbbbb" },
      noRemarks,
    );
    assert.deepEqual(pushed.changes, []);
    const nextDone = evaluatePullRequestWatch(
      pushed.next,
      { ...green, headSha: "bbbbbbbbbb" },
      noRemarks,
    );
    assert.deepEqual(
      nextDone.changes.map((change) => change.kind),
      ["checks-passed"],
    );
  });

  it.each(["pending"] as const)("reports a required rebase once with %s CI", (status) => {
    const blocked = detail({
      mergeability: "unknown",
      rebaseRequired: true,
      checks: [check("test", status)],
    });
    const first = evaluatePullRequestWatch(watch(), blocked, noRemarks);
    assert.include(
      first.changes.map((change) => change.kind),
      "needs-rebase",
    );
    assert.deepEqual(evaluatePullRequestWatch(first.next, blocked, noRemarks).changes, []);
    const unknown = evaluatePullRequestWatch(
      first.next,
      { ...blocked, rebaseRequired: undefined },
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(unknown.next, blocked, noRemarks).changes, []);
    const clean = evaluatePullRequestWatch(
      first.next,
      { ...blocked, rebaseRequired: false },
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(clean.next, blocked, noRemarks).changes, [
      { kind: "needs-rebase" },
    ]);
    assert.deepEqual(
      evaluatePullRequestWatch(first.next, { ...blocked, headSha: "bbbbbbbbbb" }, noRemarks)
        .changes,
      [],
    );
    const pushedChecking = evaluatePullRequestWatch(
      first.next,
      { ...blocked, headSha: "bbbbbbbbbb", rebaseRequired: undefined },
      noRemarks,
    );
    assert.deepEqual(pushedChecking.changes, []);
    assert.isUndefined(pushedChecking.next.rebaseRequired);
    assert.include(
      evaluatePullRequestWatch(
        pushedChecking.next,
        { ...blocked, headSha: "bbbbbbbbbb", rebaseRequired: true },
        noRemarks,
      ).changes.map((change) => change.kind),
      "needs-rebase",
    );
  });

  it.each([false])("baselines already-passed checks (required: %s)", (required) => {
    const green = detail({ checks: [{ ...check("test", "success"), required }] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, noRemarks);
    assert.deepEqual(baseline.changes, []);
    assert.equal(baseline.next.headSha, green.headSha);
    assert.isTrue(baseline.next.passed);
    assert.deepEqual(baseline.next.passedChecks, ["test"]);
    assert.isFalse(baseline.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, noRemarks).changes, []);

    const pending = evaluatePullRequestWatch(
      baseline.next,
      detail({ checks: [{ ...check("test", "pending"), required }] }),
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    const failed = evaluatePullRequestWatch(
      pending.next,
      detail({ checks: [{ ...check("test", "failure"), required }] }),
      noRemarks,
    );
    assert.equal(failed.changes[0]?.kind, "checks-finished");
    const passed = evaluatePullRequestWatch(failed.next, green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1, required }]);
    assert.deepEqual(evaluatePullRequestWatch(passed.next, green, noRemarks).changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(passed.next, { ...green, headSha: "bbbbbbbbbb" }, noRemarks).changes,
      [{ kind: "checks-passed", count: 1, required }],
    );
  });

  it.each([false])("reports CI that passes during registration once (required: %s)", (required) => {
    const green = detail({ checks: [{ ...check("test", "success"), required }] });
    for (const awaitingBaseline of ["all", "checks"] as const) {
      const first = evaluatePullRequestWatch(
        watch({ awaitingBaseline, checksPending: true }),
        green,
        noRemarks,
      );
      assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required }]);
      assert.isFalse(first.next.checksPending);
      assert.deepEqual(evaluatePullRequestWatch(first.next, green, noRemarks).changes, []);
    }
  });

  it("baselines existing failures and conflicts, then reports new ones", () => {
    const broken = detail({
      checks: [check("lint", "failure"), check("test", "pending")],
      mergeability: "conflicting",
      rebaseRequired: true,
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      broken,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    assert.deepEqual(baseline.next.failedChecks, ["lint"]);
    assert.isFalse(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.isTrue(baseline.next.rebaseRequired);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, broken, noRemarks).changes, []);

    const failed = evaluatePullRequestWatch(
      baseline.next,
      { ...broken, checks: [check("lint", "failure"), check("test", "failure")] },
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      {
        kind: "checks-finished",
        passed: 0,
        failing: [check("lint", "failure"), check("test", "failure")],
      },
    ]);
    const clean = evaluatePullRequestWatch(
      failed.next,
      detail({ rebaseRequired: false }),
      noRemarks,
    );
    assert.deepEqual(clean.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, broken, noRemarks).changes, [
      { kind: "conflicting" },
      { kind: "needs-rebase" },
    ]);
  });

  it("reports failures after all checks finish when CI was pending at the start", () => {
    const red = detail({ checks: [check("lint", "failure"), check("test", "pending")] });
    const pending = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      red,
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(
        pending.next,
        detail({ checks: [check("lint", "failure"), check("test", "success")] }),
        noRemarks,
      ).changes,
      [{ kind: "checks-finished", passed: 1, failing: [check("lint", "failure")] }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all", checksPending: false }),
        red,
        noRemarks,
      ).changes,
      [],
    );

    // A read the host could not finish keeps the baseline and must keep the seed with it.
    const placeholder = { ...check("Workflow approval status", "pending"), placeholder: true };
    const incomplete = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      detail({ checks: [check("lint", "success"), placeholder] }),
      noRemarks,
    );
    assert.deepEqual(incomplete.changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(
        incomplete.next,
        detail({ checks: [check("lint", "success"), check("gated", "failure")] }),
        noRemarks,
      ).changes,
      [{ kind: "checks-finished", passed: 1, failing: [check("gated", "failure")] }],
    );
  });

  it("reports remarks after the watch started while baselining checks and conflicts", () => {
    const green = detail({
      checks: [check("test", "success")],
      mergeability: "conflicting",
    });
    const comments = [
      remark("reviewer", "2026-10-02T11:00:00Z"),
      remark("reviewer", "2026-10-02T12:06:00Z"),
    ];
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, comments);
    assert.deepEqual(baseline.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.isTrue(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.equal(baseline.next.wakes, 1);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, comments).changes, []);
  });

  it.each(["success"] as const)(
    "reports %s on checks that appear after a first read without any",
    (status) => {
      const empty = evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all" }),
        detail({ checks: [] }),
        noRemarks,
      );
      assert.deepEqual(empty.changes, []);
      assert.isUndefined(empty.next.awaitingBaseline);
      assert.isTrue(empty.next.checksPending);
      assert.deepEqual(
        evaluatePullRequestWatch(empty.next, detail({ checks: [check("test", status)] }), noRemarks)
          .changes,
        status === "success"
          ? [{ kind: "checks-passed", count: 1, required: false }]
          : [{ kind: "checks-failed", failed: [check("test", "failure")] }],
      );
    },
  );

  it("reports pending advisory checks finishing after a required-check baseline", () => {
    const initial = detail({
      checks: [{ ...check("test", "success"), required: true }, check("bot", "pending")],
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      initial,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    const settled = evaluatePullRequestWatch(
      baseline.next,
      {
        ...initial,
        checks: [initial.checks[0]!, check("bot", "success")],
      },
      noRemarks,
    );
    assert.deepEqual(settled.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        settled.next,
        {
          ...initial,
          checks: [initial.checks[0]!, check("bot", "success")],
        },
        noRemarks,
      ).changes,
      [],
    );
  });

  it("tells of a job held for a deployment review, and once more when the other checks pass", () => {
    const deploy = { ...check("deploy", "action-required"), url: `${run(1)}/job/2` };
    const running = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    assert.deepEqual(running.changes, [{ kind: "checks-awaiting-approval", checks: [deploy] }]);

    // A read that misses the hold keeps the wake owed.
    const omitted = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(omitted.changes, []);
    // A queued workflow is listed under its own name until its jobs start.
    const queued = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("CI", "pending"), deploy] }),
      noRemarks,
    );
    const started = evaluatePullRequestWatch(
      queued.next,
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    assert.deepEqual(started.changes, []);
    const held = detail({ checks: [check("test", "success"), deploy] });
    for (const before of [running, omitted, started]) {
      const settled = evaluatePullRequestWatch(before.next, held, noRemarks);
      assert.deepEqual(settled.changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: [deploy] },
      ]);
      assert.isFalse(settled.next.checksPending);
      assert.deepEqual(evaluatePullRequestWatch(settled.next, held, noRemarks).changes, []);
      // A rerun during the same hold is not more news.
      const rerun = evaluatePullRequestWatch(
        settled.next,
        detail({ checks: [check("test", "pending"), deploy] }),
        noRemarks,
      );
      assert.deepEqual(evaluatePullRequestWatch(rerun.next, held, noRemarks).changes, []);
    }

    // CI that registers after the hold, or fails and is fixed during it, owes the same wake.
    const alone = evaluatePullRequestWatch(watch(), detail({ checks: [deploy] }), noRemarks);
    const failing = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [check("test", "failure"), deploy] }),
      noRemarks,
    );
    const late = evaluatePullRequestWatch(
      alone.next,
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    for (const before of [late, failing]) {
      assert.deepEqual(evaluatePullRequestWatch(before.next, held, noRemarks).changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: [deploy] },
      ]);
    }

    // CI can finish between reads, right after a push or as another job is held.
    const pushed = { headSha: "bbbbbbbbbb", checks: [check("test", "success"), deploy] };
    const preview = { ...check("preview", "action-required"), url: `${run(1)}/job/3` };
    const both = { checks: [check("test", "success"), deploy, preview] };
    for (const [read, holds] of [
      [pushed, [deploy]],
      [both, [deploy, preview]],
    ] as const) {
      assert.deepEqual(evaluatePullRequestWatch(alone.next, detail(read), noRemarks).changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: holds },
      ]);
    }

    // An optional hold, or its job after approval, leaves the required checks to pass alone.
    const required = { ...check("test", "success"), required: true };
    for (const status of ["action-required", "pending"] as const) {
      const optional = { checks: [required, check("lint", "pending"), { ...deploy, status }] };
      const passed = evaluatePullRequestWatch(running.next, detail(optional), noRemarks);
      assert.deepEqual(passed.changes[0], { kind: "checks-passed", count: 1, required: true });
      // The same required checks are not told twice when the owed check goes away.
      const gone = detail({ checks: [required, deploy] });
      assert.deepEqual(evaluatePullRequestWatch(passed.next, gone, noRemarks).changes, []);
      // The deploy stays owed through a read that misses it.
      const missed = evaluatePullRequestWatch(
        passed.next,
        detail({ checks: [required] }),
        noRemarks,
      );
      const deployed = detail({ checks: [required, { ...deploy, status: "success" }] });
      assert.deepEqual(missed.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(missed.next, deployed, noRemarks).changes, [
        { kind: "checks-passed", count: 2, required: false },
      ]);
    }
    const gated = detail({ checks: [required, { ...deploy, required: true }] });
    const blocked = evaluatePullRequestWatch(alone.next, gated, noRemarks);
    assert.deepEqual(blocked.changes, []);
  });

  it("tells of each held job in one workflow run, and keeps a hold that a read misses", () => {
    const job = (name: string, status: PullRequestCheck["status"], id: number) => ({
      ...check(name, status),
      url: `${run(1)}/job/${id}`,
    });
    const test = job("test", "success", 1);
    const staging = job("deploy-staging", "action-required", 2);
    const first = evaluatePullRequestWatch(watch(), detail({ checks: [test, staging] }), noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-awaiting-approval", checks: [staging] }]);

    // Older versions saved the run URL for a held job.
    const legacy = evaluatePullRequestWatch(
      { ...first.next, awaitingApproval: [run(1)] },
      detail({ checks: [test, staging] }),
      noRemarks,
    );
    assert.deepEqual(legacy.changes, []);
    assert.deepEqual(legacy.next.awaitingApproval, first.next.awaitingApproval);

    const missed = evaluatePullRequestWatch(first.next, detail({ checks: [test] }), noRemarks);
    assert.deepEqual(missed.changes, []);
    assert.isFalse(missed.next.passed);

    const deployed = job("deploy-staging", "success", 2);
    const production = job("deploy-production", "action-required", 3);
    // Approving the first hold early keeps the wake owed for the checks still running.
    const lint = (status: PullRequestCheck["status"]) => ({ ...job("lint", status, 9), url: null });
    let early = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [lint("pending"), staging] }),
      noRemarks,
    );
    early = evaluatePullRequestWatch(
      early.next,
      detail({ checks: [lint("pending"), deployed] }),
      noRemarks,
    );
    assert.deepEqual(early.changes, []);
    early = evaluatePullRequestWatch(
      early.next,
      detail({ checks: [lint("success"), deployed, production] }),
      noRemarks,
    );
    assert.deepEqual(early.changes, [
      { kind: "checks-passed", count: 2, required: false },
      { kind: "checks-awaiting-approval", checks: [production] },
    ]);
    const second = detail({ checks: [test, deployed, production] });
    const next = evaluatePullRequestWatch(missed.next, second, noRemarks);
    assert.deepEqual(next.changes, [
      { kind: "checks-passed", count: 2, required: false },
      { kind: "checks-awaiting-approval", checks: [production] },
    ]);
    const done = detail({ checks: [test, deployed, { ...production, status: "success" }] });
    assert.deepEqual(evaluatePullRequestWatch(next.next, done, noRemarks).changes, [
      { kind: "checks-passed", count: 3, required: false },
    ]);
  });

  it("reports each workflow awaiting approval once, even across incomplete reads", () => {
    const bot = check("bot", "success");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [bot, approval] });
    const first = evaluatePullRequestWatch(watch(), gated, noRemarks);
    assert.deepEqual(first.changes, []);

    // GitHub's approval read can answer empty while the rest of the checks read fine.
    const missing = evaluatePullRequestWatch(first.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(missing.changes, []);
    assert.isFalse(missing.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(missing.next, gated, noRemarks).changes, []);
    const later = { ...check("Preview", "action-required"), url: run(2) };
    const another = { ...approval, url: run(3) };
    const batch = detail({ checks: [approval, later, another, later] });
    const more = evaluatePullRequestWatch(missing.next, batch, noRemarks);
    assert.deepEqual(more.changes, [
      { kind: "checks-awaiting-approval", checks: [later, another] },
    ]);
    assert.deepEqual(evaluatePullRequestWatch(more.next, batch, noRemarks).changes, []);

    const unnamed = { ...check("Docs", "action-required"), url: null };
    const named = detail({ checks: [bot, unnamed] });
    const alone = evaluatePullRequestWatch(watch(), named, noRemarks);
    assert.deepEqual(alone.changes, []);
    const placeholder = { ...unnamed, name: "Workflow approval status", placeholder: true };
    const unlisted = evaluatePullRequestWatch(
      alone.next,
      detail({ checks: [bot, placeholder] }),
      noRemarks,
    );
    assert.deepEqual(unlisted.changes, []);
    assert.isFalse(unlisted.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(unlisted.next, named, noRemarks).changes, []);
    const dropped = evaluatePullRequestWatch(alone.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(dropped.changes, []);
    assert.isFalse(dropped.next.passed);
    assert.deepEqual(dropped.next.awaitingApproval, [unnamed.name]);
    assert.deepEqual(evaluatePullRequestWatch(dropped.next, named, noRemarks).changes, []);
    const namedPending = evaluatePullRequestWatch(
      dropped.next,
      detail({
        checks: [
          { ...bot, required: true },
          { ...unnamed, status: "pending" },
        ],
      }),
      noRemarks,
    );
    assert.deepEqual(namedPending.changes, []);
    assert.isFalse(namedPending.next.passed);
    const namedDone = detail({ checks: [bot, { ...unnamed, status: "success" }] });
    const namedFinished = evaluatePullRequestWatch(namedPending.next, namedDone, noRemarks);
    assert.deepEqual(namedFinished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(namedFinished.next.awaitingApproval, []);
    assert.deepEqual(
      evaluatePullRequestWatch(namedFinished.next, namedDone, noRemarks).changes,
      [],
    );
    const pushed = detail({ headSha: "bbbbbbbbbb", checks: [bot] });
    assert.deepEqual(evaluatePullRequestWatch(missing.next, pushed, noRemarks).changes, [
      { kind: "checks-passed", count: 1, required: false },
    ]);

    // Approved, the run's jobs carry their own names under the run's URL.
    const job = { ...check("lint", "success"), url: `${run(1)}/job/7` };
    const pending = { ...check("test", "pending"), url: `${run(1)}/job/8` };
    const required = { ...bot, required: true };
    const gatedRequired = detail({ checks: [required, approval] });
    const running = evaluatePullRequestWatch(
      evaluatePullRequestWatch(watch(), gatedRequired, noRemarks).next,
      detail({ checks: [required, job, pending] }),
      noRemarks,
    );
    assert.deepEqual(running.changes, []);
    assert.isFalse(running.next.passed);
    assert.deepEqual(running.next.awaitingApproval, [`${run(1)}/`]);
    const overlap = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [required, job, { ...pending, url: `${run(2)}/job/9` }] }),
      noRemarks,
    );
    assert.deepEqual(overlap.changes, []);
    assert.isFalse(overlap.next.passed);
    assert.deepEqual(overlap.next.awaitingApproval, [`${run(1)}/`]);
    const unlinked = evaluatePullRequestWatch(
      overlap.next,
      detail({ checks: [required, job, { ...pending, url: null }] }),
      noRemarks,
    );
    assert.deepEqual(unlinked.changes, []);
    assert.isFalse(unlinked.next.passed);
    assert.deepEqual(unlinked.next.awaitingApproval, [`${run(1)}/`]);
    const advisory = evaluatePullRequestWatch(
      unlinked.next,
      detail({ checks: [required, job, { ...pending, url: "https://ci.example/test" }] }),
      noRemarks,
    );
    assert.deepEqual(advisory.changes, []);
    assert.deepEqual(advisory.next.awaitingApproval, []);
    const completed = detail({ checks: [required, job, { ...pending, status: "success" }] });
    const finished = evaluatePullRequestWatch(unlinked.next, completed, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 3, required: false }]);
    assert.deepEqual(finished.next.awaitingApproval, []);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, completed, noRemarks).changes, []);

    const done = evaluatePullRequestWatch(missing.next, detail({ checks: [bot, job] }), noRemarks);
    assert.deepEqual(done.changes, [{ kind: "checks-passed", count: 2, required: false }]);
  });

  it("reports finished failures even when another check awaits approval", () => {
    const pending = detail({ checks: [check("lint", "failure"), check("test", "pending")] });
    const first = evaluatePullRequestWatch(watch(), pending, noRemarks);
    assert.deepEqual(first.changes, []);
    const gated = detail({ checks: [check("lint", "failure"), check("CI", "action-required")] });
    assert.deepEqual(
      evaluatePullRequestWatch(first.next, gated, noRemarks).changes.map((c) => c.kind),
      ["checks-finished"],
    );
  });

  it("waits for all checks even when required checks have passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const green = detail({
      checks: [required("test", "success"), required("lint", "success"), check("bot", "pending")],
    });
    const passed = evaluatePullRequestWatch(watch(), green, noRemarks);
    assert.deepEqual(passed.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(passed.next, green, noRemarks).changes, []);

    const plain = detail({ checks: [check("test", "success"), check("bot", "pending")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), plain, noRemarks).changes, []);
  });

  // regression: #32276 a pending read on the same head forgot the pass already told
  it.each([false, true])(
    "checks passing again after a pending read is not news (required: %s)",
    (required) => {
      const at = (status: PullRequestCheck["status"]) =>
        detail({ checks: [{ ...check("test", status), required }] });
      const passed = evaluatePullRequestWatch(watch(), at("success"), noRemarks);
      assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1, required: false }]);
      const rerun = evaluatePullRequestWatch(passed.next, at("pending"), noRemarks);
      assert.deepEqual(rerun.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(rerun.next, at("success"), noRemarks).changes, []);
    },
  );

  // regression: #23712 the rest of the checks finishing must wake the agent
  it("wakes when all checks finish after the required ones passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const early = detail({
      checks: [required("test", "success"), check("e2e", "pending")],
    });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.changes, []);

    const done = detail({
      checks: [required("test", "success"), check("e2e", "success")],
    });
    const final = evaluatePullRequestWatch(first.next, done, noRemarks);
    assert.deepEqual(
      final.changes.map((change) => change.kind),
      ["checks-passed"],
    );
    assert.deepEqual(evaluatePullRequestWatch(final.next, done, noRemarks).changes, []);
    // A later advisory job running and passing is not more news.
    const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
    const churn = evaluatePullRequestWatch(final.next, botPending, noRemarks);
    assert.deepEqual(churn.changes, []);
    const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

    // A pending check that turns required on the next read still finishes with one wake.
    const promoted = detail({
      checks: [required("test", "success"), required("e2e", "success")],
    });
    const gated = evaluatePullRequestWatch(first.next, promoted, noRemarks);
    assert.deepEqual(gated.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(gated.next, promoted, noRemarks).changes, []);

    // Nothing else was pending when the required ones passed, so nothing more is owed.
    const green = evaluatePullRequestWatch(watch(), done, noRemarks);
    assert.deepEqual(green.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(green.next, botDone, noRemarks).changes, []);
  });

  // regression: #30530 a failure told while other checks ran left the agent waiting for them forever
  it.each([true])(
    "wakes once when the other checks finish after one failed (required: %s)",
    (required) => {
      const gated = (name: string, status: PullRequestCheck["status"]) => ({
        ...check(name, status),
        required,
      });
      const labels = gated("labels", "failure");
      const running = detail({
        checks: [labels, gated("test", "pending"), gated("docs", "pending")],
      });
      const failure = evaluatePullRequestWatch(watch(), running, noRemarks);
      assert.deepEqual(failure.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(failure.next, running, noRemarks).changes, []);

      const done = detail({ checks: [labels, gated("test", "success"), gated("docs", "skipped")] });
      const finished = evaluatePullRequestWatch(failure.next, done, noRemarks);
      assert.deepEqual(finished.changes, [
        { kind: "checks-finished", passed: 1, failing: [labels] },
      ]);
      assert.equal(
        pullRequestWatchMessage({
          number: 1,
          url: "https://github.com/o/r/pull/1",
          baseBranch: "main",
          headSha: finished.next.headSha,
          report: finished,
        }).notification.outcome,
        "failed",
      );
      assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);

      // A later job running and passing is not more news.
      const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
      const churn = evaluatePullRequestWatch(finished.next, botPending, noRemarks);
      assert.deepEqual(churn.changes, []);
      const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
      assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

      // A watch started after the failure is still owed the news that the rest finished.
      const late = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), running, noRemarks);
      assert.deepEqual(late.changes, []);
      assert.deepEqual(
        evaluatePullRequestWatch(late.next, done, noRemarks).changes,
        finished.changes,
      );
    },
  );

  it("reports a failed outcome after a rerun on the same head", () => {
    const failed = detail({ checks: [check("labels", "failure"), check("test", "failure")] });
    const first = evaluatePullRequestWatch(watch(), failed, noRemarks);
    assert.deepEqual(
      first.changes.map((change) => change.kind),
      ["checks-finished"],
    );
    const running = evaluatePullRequestWatch(
      first.next,
      detail({ checks: [check("labels", "failure"), check("test", "pending")] }),
      noRemarks,
    );
    const done = detail({ checks: [check("labels", "failure"), check("test", "success")] });
    assert.deepEqual(
      evaluatePullRequestWatch(running.next, done, noRemarks).changes.map((c) => c.kind),
      ["checks-finished"],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        running.next,
        { ...done, headSha: "bbbbbbbbbb" },
        noRemarks,
      ).changes.map((change) => change.kind),
      ["checks-finished"],
    );
  });

  it("does not repeat a passed outcome when another check appears", () => {
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    const both = detail({ checks: [check("test", "success"), check("e2e", "success")] });
    const second = evaluatePullRequestWatch(first.next, both, noRemarks);
    assert.deepEqual(second.changes, []);
    // regression: #16208 a check list that varies between reads must not wake again and again
    const flipped = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(flipped.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(flipped.next, both, noRemarks).changes, []);

    // Advisory names told earlier do not hide a check that later turns required.
    const required = (name: string) => ({ ...check(name, "success"), required: true });
    const promoted = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [required("test"), check("e2e", "success")] }),
      noRemarks,
    );
    assert.deepEqual(promoted.changes, []);
    const gated = detail({
      checks: [required("test"), required("e2e"), check("deploy", "pending")],
    });
    assert.deepEqual(evaluatePullRequestWatch(promoted.next, gated, noRemarks).changes, []);
  });

  it("reports edits after the watermark once and counts them toward the wake limit", () => {
    const old = remark("greptile[bot]", "2026-10-02T11:00:00Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarkIds: [old.id],
      wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [old]).changes, []);
    const edited = { ...old, editedAt: "2026-10-02T12:06:00Z" };
    const report = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [edited] }]);
    assert.equal(report.next.remarksThrough, edited.editedAt);
    assert.deepEqual(report.next.remarkIds, [old.id]);
    assert.isTrue(report.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited]).changes, []);
    const late = { ...edited, id: "late" };
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited, late]).changes, [
      { kind: "remarks", remarks: [late] },
    ]);
  });

  it("does not treat a failed check read as a rerun", () => {
    const failed = detail({ checks: [check("lint", "failure")] });
    const reported = evaluatePullRequestWatch(watch(), failed, noRemarks);
    assert.equal(reported.changes.length, 1);
    const unreadable = evaluatePullRequestWatch(reported.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(unreadable.next, failed, noRemarks).changes, []);
  });

  it("reports remarks from others once and never the agent's own", () => {
    const comments = [
      remark("agent-user", "2026-10-02T12:05:00Z", "Fixed in the latest push."),
      remark("macroscope-app[bot]", "2026-10-02T12:06:00Z"),
      remark("reviewer", "2026-10-02T11:00:00Z", "Older than the watch."),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.equal(report.next.remarksThrough, "2026-10-02T12:06:00Z");
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it("records Codex progress without waking the agent and reports findings and the edited result", () => {
    const codexSummary = (
      status: "running" | "completed",
      findings: boolean | null,
      heading: string,
    ): PullRequestComment => {
      const state = JSON.stringify({
        code_review: {
          commit_sha: "aaaaaaaaaa",
          has_any_findings: findings,
          has_unresolved_findings: findings,
          status,
        },
        security_review: {
          commit_sha: null,
          has_any_findings: null,
          has_unresolved_findings: null,
          status: null,
        },
      });
      return {
        ...remark(
          "chatgpt-codex-connector[bot]",
          "2026-10-02T12:05:00Z",
          `<!-- codex-pull-request-review-summary -->
<!-- codex-review-state:v1 ${state} -->

<details>
<summary><strong>Codex Review Summary</strong>: ${heading}</summary>`,
        ),
        kind: "issue-comment",
        path: null,
      };
    };
    const first = evaluatePullRequestWatch(watch(), detail(), [
      codexSummary("running", null, "🔄 Running"),
    ]);
    assert.deepEqual(first.changes, []);
    assert.equal(first.next.wakes, 0);

    const finding = codexSummary("running", true, "🔄 Running");
    assert.deepEqual(evaluatePullRequestWatch(watch(), detail(), [finding]).changes, [
      { kind: "remarks", remarks: [finding] },
    ]);

    const completed = {
      ...codexSummary("completed", false, "✅ Completed"),
      editedAt: "2026-10-02T12:06:00Z",
    };
    const result = evaluatePullRequestWatch(first.next, detail(), [completed]);
    assert.deepEqual(result.changes, [{ kind: "remarks", remarks: [completed] }]);
    assert.deepEqual(evaluatePullRequestWatch(result.next, detail(), [completed]).changes, []);
  });

  it("reports a CodeRabbit limit notice only when its failed checks are news", () => {
    const limit =
      "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> [!WARNING]\n> ## Review limit reached\n";
    const docs = "Failed checks (1 warning)\n| Docstring Coverage |";
    const title = "Failed checks (1 warning)\n| Title check |";
    let watching = watch();
    const wakes = [
      docs,
      limit + docs,
      limit + title,
      limit + title,
      "All passed",
      limit + title,
    ].map((body, minute) => {
      const report = evaluatePullRequestWatch(watching, detail(), [
        {
          ...remark("coderabbitai[bot]", "2026-10-02T12:05:00Z", body),
          id: "summary",
          kind: "issue-comment",
          editedAt: `2026-10-02T12:1${minute}:00Z`,
        },
      ]);
      watching = report.next;
      return report.changes.length;
    });
    assert.deepEqual(wakes, [1, 0, 1, 0, 1, 1]);
  });

  it("keeps other replies and outcomes actionable beside CodeRabbit progress and limit notices", () => {
    const limitMarker = "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->";
    const limitNotice = `${limitMarker}\n\n> [!WARNING]\n> ## Review limit reached\n> \n> Wait.`;
    const bodies = [
      codeRabbitReply("Full review triggered.", "Actions performed"),
      limitNotice,
      `${limitNotice.padEnd(2_500)}\n<summary>❌ Failed checks (1 warning)</summary>`,
      `${limitMarker}\n\n> [!IMPORTANT]\n> ## Review skipped\n> \n> Too many files!`,
      codeRabbitReply("Unable to review.", "Action not completed"),
      codeRabbitReply("Here is the answer to your question."),
      "Review triggered.",
      codeRabbitReply("Review triggered.").replace(
        "<!-- This is an auto-generated reply by CodeRabbit -->",
        "",
      ),
    ];
    const comments = [
      ...bodies.map((body, index) => ({
        ...remark("coderabbitai[bot]", "2026-10-02T12:06:00Z", body),
        id: `coderabbit-${index}`,
      })),
      remark("other-bot[bot]", "2026-10-02T12:06:00Z", bodies[0]),
      remark("reviewer", "2026-10-02T12:06:00Z", bodies[0]),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: comments.slice(2) }]);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it.each([
    [
      "a bot's leading badge",
      '<a href="https://app.coderabbit.ai/change-stack/o/r/pull/1?cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://coderabbit.ai/badge-dark.svg"><img alt="Severity > `Minor`" src="https://coderabbit.ai/badge.svg"></picture></a>\r\n\r\n_⚠️ Potential issue_ | _🟠 Major_\r\n\r\n**Guard the empty list.**',
      "_⚠️ Potential issue_ | _🟠 Major_ **Guard the empty list.**",
    ],
  ])("quotes a remark's text without its HTML tags: %s", (_name, body, quoted) => {
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: null,
      report,
    });
    assert.include(text, `: "${quoted}" `);
  });

  it("reports a conflict once, until the branch is clean again", () => {
    const conflicting = detail({ mergeability: "conflicting" });
    const first = evaluatePullRequestWatch(watch(), conflicting, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "conflicting" }]);
    const { headSha: _unreadHead, ...headUnread } = conflicting;
    const unread = evaluatePullRequestWatch(first.next, headUnread, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(unread.next, conflicting, noRemarks).changes, []);
    const recomputing = evaluatePullRequestWatch(
      first.next,
      detail({ mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(recomputing.next, conflicting, noRemarks).changes,
      [],
    );
    const clean = evaluatePullRequestWatch(first.next, detail(), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, conflicting, noRemarks).changes, [
      { kind: "conflicting" },
    ]);
    const pushed = { headSha: "bbbbbbbbbb" };
    const recomputed = evaluatePullRequestWatch(
      first.next,
      detail({ ...pushed, mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        recomputed.next,
        detail({ ...pushed, mergeability: "conflicting" }),
        noRemarks,
      ).changes,
      [],
    );
  });

  it("wakes for merge queue removals", () => {
    const green = detail({ checks: [check("test", "success")] });
    const watching = evaluatePullRequestWatch(watch(), green, noRemarks).next;
    const removed = detail({
      ...green,
      mergeQueueRemoval: {
        id: "first",
        removedAt: "2026-10-02T12:10:00Z",
        reason: "Merge conflict",
      },
    });
    const first = evaluatePullRequestWatch(watching, removed, noRemarks);
    assert.deepEqual(
      first.changes.map((c) => c.kind),
      ["merge-queue-removed"],
    );
    assert.equal(first.next.mergeQueueRemovalId, "first");
    assert.deepEqual(evaluatePullRequestWatch(first.next, removed, noRemarks).changes, []);
  });

  it("stays quiet when the queue lets go of a pull request by merging it", () => {
    const watching = evaluatePullRequestWatch(watch(), detail(), noRemarks).next;
    const merging = detail({
      mergeQueueRemoval: { id: "landed", removedAt: "2026-10-02T12:10:00Z", reason: "merged" },
    });
    const read = evaluatePullRequestWatch(watching, merging, noRemarks);
    assert.deepEqual(read.changes, []);
    assert.equal(read.next.mergeQueueRemovalId, "landed");
  });

  it("stops after the wake limit unless the head moves", () => {
    const comments = [remark("reviewer", "2026-10-02T12:10:00Z")];
    const tired = watch({ headSha: "aaaaaaaaaa", wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1 });
    assert.isTrue(evaluatePullRequestWatch(tired, detail(), comments).exhausted);
    const pushed = evaluatePullRequestWatch(tired, detail({ headSha: "cccccccccc" }), comments);
    assert.isFalse(pushed.exhausted);
    assert.equal(pushed.next.wakes, 1);
  });

  const anHourLater = (
    first: ThreadPullRequestWatch,
    read: Detail,
  ): ReadonlyArray<ReadonlyArray<string>> => {
    const kinds: Array<ReadonlyArray<string>> = [];
    let current = first;
    for (let minute = 0; minute <= 60; minute += 10) {
      const { changes, next } = evaluate(current, read, noRemarks, minute * 60_000);
      kinds.push(changes.map((change) => change.kind));
      current = next;
    }
    return kinds;
  };

  it("keeps the no-checks timeout quiet", () => {
    assert.deepEqual(
      anHourLater(watch({ awaitingBaseline: "all" }), detail({ checks: [] })).flat(),
      [],
    );
  });

  it("tells of a new head without checks on any host when checks ran on the previous one", () => {
    const host = { capabilities: capabilities(false) };
    const running = evaluatePullRequestWatch(watch(), detail(host), noRemarks).next;
    const withoutChecks = detail({ ...host, headSha: "bbbbbbbbbb", checks: [] });
    assert.deepEqual(anHourLater(running, withoutChecks).flat(), ["no-checks"]);
    assert.deepEqual(anHourLater(watch({ headSha: "aaaaaaaaaa" }), withoutChecks).flat(), []);
  });
});

describe("pullRequestWatchMessage", () => {
  it("is never offered back as a Tab suggestion", () => {
    const { text } = pullRequestWatchMessage({
      number: 42,
      url: "https://github.com/acme/app/pull/42",
      baseBranch: "main",
      headSha: "0123456789abcdef",
      report: {
        changes: [{ kind: "checks-passed", count: 8, required: true }],
        next: watch(),
        exhausted: false,
      },
    });
    const turn = {
      message: {
        messageId: MessageId.make("message:watch"),
        text: "watch this pr",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
      inlineContextLength: 0,
      appThread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("t"),
        },
      },
    } as const;
    assert.isNull(offerablePromptSuggestion(turn, text));
    assert.equal(
      offerablePromptSuggestion(turn, "Update the PR description too"),
      "Update the PR description too",
    );
  });
});

const encodeWatch = Schema.encodeSync(ThreadPullRequestWatch);
const decodeWatch = Schema.decodeUnknownSync(ThreadPullRequestWatch);

describe("evaluatePullRequestWatchFastWake", () => {
  const R = "2026-10-02T13:00:00.000Z";
  const job = (
    name: string,
    status: PullRequestCheck["status"],
    url: string | null,
    completedAt?: string,
  ): PullRequestCheck => ({
    name,
    status,
    description: null,
    url,
    ...(completedAt === undefined ? {} : { completedAt }),
  });
  const told = (overrides: Partial<ThreadPullRequestWatch> = {}) =>
    watch({
      headSha: "aaaaaaaaaa",
      passed: true,
      passedChecks: ["A"],
      reportedCheckOutcomes: ["passed"],
      reportedCheckRuns: [`${run(1)}/attempts/1`],
      checksPending: false,
      checksAwaitedSince: null,
      ...overrides,
    });
  const read = (
    checks: ReadonlyArray<PullRequestCheck>,
    ready: { readonly isDraft?: boolean; readonly readyForReviewAt?: string } = {},
  ): FastWakeDetail => ({
    ...detail({ checks: [...checks] }),
    isDraft: ready.isDraft ?? false,
    ...(ready.readyForReviewAt === undefined ? {} : { readyForReviewAt: ready.readyForReviewAt }),
  });
  const A = job("A", "success", "https://github.com/o/r/actions/runs/1/job/1");
  // The watch is saved and reloaded between reads, as across a server restart.
  const reload = (next: ThreadPullRequestWatch) =>
    decodeWatch(JSON.parse(JSON.stringify(encodeWatch(next))));

  type Row = readonly [
    name: string,
    start: ThreadPullRequestWatch,
    // A step marked "flag off" is read by main's evaluator, as after the flag is turned off.
    steps: ReadonlyArray<
      readonly [FastWakeDetail, ReadonlyArray<string>] | readonly [FastWakeDetail, [], "flag off"]
    >,
    flagOffMatches?: true,
  ];
  const rows: ReadonlyArray<Row> = [
    [
      "1 / #185 F1 / F3-1: an untimed draft green and a skipped job never pass, and a fresh run still wakes",
      told({ fastWake: { isDraft: true } }),
      [
        [
          read([A, job("B", "pending", "https://github.com/o/r/actions/runs/2/job/2")]),
          ["ready-for-review"],
        ],
        [
          read([A, job("B", "skipped", "https://github.com/o/r/actions/runs/2/job/2")]),
          ["checks-stale"],
        ],
        [read([A, job("B", "skipped", "https://github.com/o/r/actions/runs/2/job/2")]), []],
        [
          read([
            A,
            job("B", "skipped", "https://github.com/o/r/actions/runs/2/job/2"),
            job("C", "pending", "https://github.com/o/r/actions/runs/3/job/3"),
          ]),
          [],
        ],
        [
          read([
            A,
            job("B", "skipped", "https://github.com/o/r/actions/runs/2/job/2"),
            job("C", "success", "https://github.com/o/r/actions/runs/3/job/3"),
          ]),
          ["checks-passed"],
        ],
        [
          read([
            A,
            job("B", "skipped", "https://github.com/o/r/actions/runs/2/job/2"),
            job("C", "success", "https://github.com/o/r/actions/runs/3/job/3"),
          ]),
          [],
        ],
      ],
    ],
    [
      "2 / #185 F2: failure, pending, failure on one head wakes as main does",
      told({
        passed: false,
        passedChecks: [],
        reportedCheckOutcomes: [],
        fastWake: { isDraft: false },
      }),
      [
        [read([job("lint", "failure", null)]), ["checks-finished"]],
        [read([job("lint", "pending", null)]), []],
        [read([job("lint", "failure", null)]), ["checks-finished"]],
      ],
      true,
    ],
    [
      "a PR opened ready wakes once for its first draft-to-ready cycle between reads",
      watch({ awaitingBaseline: "all" }),
      [
        [read([A]), []],
        [read([A]), []],
        [read([A], { readyForReviewAt: R }), ["ready-for-review", "checks-stale"]],
        [read([A]), []],
        [read([A], { readyForReviewAt: R }), []],
      ],
    ],
    [
      "3 / #185 F3: a newer ready time wakes once and tells of results from before it once",
      told({ fastWake: { isDraft: false, readyForReviewAt: "2026-10-02T12:30:00.000Z" } }),
      [
        [
          read([job("A", "success", null, "2026-10-02T12:45:00.000Z")], { readyForReviewAt: R }),
          ["ready-for-review", "checks-stale"],
        ],
        [
          read([job("A", "success", null, "2026-10-02T12:45:00.000Z")], { readyForReviewAt: R }),
          [],
        ],
      ],
    ],
    [
      "M: a flip and CI that finished after it while unwatched wake once with both",
      told({
        passed: false,
        passedChecks: [],
        reportedCheckOutcomes: [],
        fastWake: { isDraft: true },
      }),
      [
        [
          read([job("A", "success", null, "2026-10-02T13:05:00.000Z")], { readyForReviewAt: R }),
          ["ready-for-review", "checks-passed"],
        ],
        [
          read([job("A", "success", null, "2026-10-02T13:05:00.000Z")], { readyForReviewAt: R }),
          [],
        ],
      ],
    ],
    [
      "B: a baseline read records readiness and wakes for nothing already there",
      watch({ awaitingBaseline: "all" }),
      [
        [read([A], { readyForReviewAt: R }), []],
        [read([A], { readyForReviewAt: R }), []],
      ],
      true,
    ],
    [
      "B: CI pending at the start still wakes when it finishes",
      watch({ awaitingBaseline: "all" }),
      [
        [read([job("A", "pending", null)], { readyForReviewAt: R }), []],
        [read([job("A", "success", null)], { readyForReviewAt: R }), ["checks-passed"]],
      ],
      true,
    ],
    [
      "#185 R2-2: an old timed required success and an untimed optional one stay quiet across reloads",
      watch({ awaitingBaseline: "all" }),
      [
        [
          read(
            [
              { ...job("req", "success", null, "2026-10-02T12:00:00.000Z"), required: true },
              job("opt", "success", null),
            ],
            { readyForReviewAt: R },
          ),
          [],
        ],
        [
          read(
            [
              { ...job("req", "success", null, "2026-10-02T12:00:00.000Z"), required: true },
              job("opt", "success", null),
            ],
            { readyForReviewAt: R },
          ),
          [],
        ],
      ],
      true,
    ],
    [
      "carry-forward: an old success sharing a queued run's name is not fresh when that run only skips",
      told({ passedChecks: ["build"], fastWake: { isDraft: true } }),
      [
        [
          read([job("build", "pending", "https://github.com/o/r/actions/runs/9/job/9")]),
          ["ready-for-review"],
        ],
        [
          read([
            job("build", "success", "https://github.com/o/r/actions/runs/1/job/1"),
            job("deploy", "skipped", "https://github.com/o/r/actions/runs/9/job/10"),
          ]),
          ["checks-stale"],
        ],
      ],
    ],
    [
      "carry-forward: without check URLs, a pending name and an older same-name success prove nothing",
      told({ passedChecks: ["build"], fastWake: { isDraft: true } }),
      [
        [read([job("build", "pending", null)]), ["ready-for-review"]],
        [read([job("build", "success", null), job("deploy", "skipped", null)]), ["checks-stale"]],
      ],
    ],
    [
      "a told green seen stale after ready stays told when the pull request goes back to draft",
      told({ fastWake: { isDraft: true } }),
      [
        [read([A]), ["ready-for-review", "checks-stale"]],
        [read([A], { isDraft: true }), []],
        [read([A], { isDraft: true }), []],
      ],
    ],
    [
      "a told green seen stale after ready stays told when the flag is turned off",
      told({ fastWake: { isDraft: true } }),
      [
        [read([A]), ["ready-for-review", "checks-stale"]],
        [read([A]), [], "flag off"],
      ],
    ],
    [
      "an undetectable ready, draft, ready flip while unwatched behaves as main",
      told({ fastWake: { isDraft: false, readyForReviewAt: R } }),
      [[read([A], { readyForReviewAt: R }), []]],
      true,
    ],
    [
      "matches a pending run to its completed result when the URL has surrounding whitespace",
      told({ fastWake: { isDraft: true } }),
      [
        [
          read([job("A", "pending", " https://github.com/o/r/actions/runs/2/job/2 ")]),
          ["ready-for-review"],
        ],
        [
          read([job("A", "success", " https://github.com/o/r/actions/runs/2/job/2 ")]),
          ["checks-passed"],
        ],
      ],
    ],
    [
      "reports fresh CI in an open ready epoch after an incomplete baseline",
      told({
        awaitingBaseline: "checks",
        fastWake: { isDraft: false, readyForReviewAt: R, readyEpoch: { ran: [] } },
      }),
      [
        [
          read([job("A", "success", null, "2026-10-02T13:05:00.000Z")], { readyForReviewAt: R }),
          ["checks-passed"],
        ],
      ],
    ],
    [
      "a push ends the ready epoch, so its own CI wakes as main",
      told({ fastWake: { isDraft: true } }),
      [
        [read([job("A", "pending", null)]), ["ready-for-review"]],
        [{ ...read([job("A", "success", null)]), headSha: "bbbbbbbbbb" }, ["checks-passed"]],
      ],
    ],
  ];

  it.each(rows.map((row) => ({ name: row[0], row })))("$name", ({ row }) => {
    const [, start, steps, flagOffMatches] = row;
    let fast = start;
    let main = start;
    for (const [at, expected, flag] of steps) {
      const report =
        flag === "flag off"
          ? evaluatePullRequestWatch(fast, at, noRemarks)
          : evaluatePullRequestWatchFastWake(fast, at, noRemarks, 0);
      assert.deepEqual(
        report.changes.map((change) => change.kind),
        [...expected],
      );
      fast = reload(report.next);
      if (flagOffMatches === true) {
        const off = evaluatePullRequestWatch(main, at, noRemarks);
        assert.deepEqual(
          off.changes.map((change) => change.kind),
          [...expected],
        );
        main = reload(off.next);
      }
    }
  });

  it("counts comment-only wakes while it holds a stale check result back", () => {
    const comments = [remark("reviewer", "2026-10-02T12:10:00Z")];
    const tired = told({
      wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1,
      fastWake: { isDraft: false, readyEpoch: { ran: [], staleTold: true } },
    });
    const report = evaluatePullRequestWatchFastWake(tired, read([A]), comments, 0);
    assert.deepEqual(
      report.changes.map((change) => change.kind),
      ["remarks"],
    );
    assert.equal(report.next.wakes, PULL_REQUEST_WATCH_WAKE_LIMIT);
    assert.isTrue(report.exhausted);
  });

  it("names readiness and stale results in the wake", () => {
    const report = evaluatePullRequestWatchFastWake(
      told({ fastWake: { isDraft: true } }),
      read([A]),
      noRemarks,
      0,
    );
    const { text, notification } = pullRequestWatchMessage({
      number: 3,
      url: "https://github.com/o/r/pull/3",
      baseBranch: "main",
      headSha: "aaaaaaaaaa",
      report,
    });
    assert.include(text, "- It was marked ready for review.");
    assert.include(text, "cannot tell whether its check results");
    assert.equal(notification.summary, "#3: ready for review, checks not proven new");
    assert.equal(notification.outcome, "updated");
  });
});

describe("real PR check results", () => {
  const job = (
    status: PullRequestCheck["status"],
    runId: number,
    jobId = 1,
    runAttempt = 1,
  ): PullRequestCheck => ({
    ...check(`job-${jobId}`, status),
    url: `${run(runId)}/job/${jobId}`,
    runAttempt,
  });

  it.each(["success", "failure"] as const)("wakes once for %s after a skipped run", (status) => {
    const skipped = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [job("skipped", 1)] }),
      noRemarks,
    );
    assert.deepEqual(skipped.changes, []);
    const result = detail({ checks: [job(status, 2), job("skipped", 2, 2)] });
    const completed = evaluatePullRequestWatch(skipped.next, result, noRemarks);
    assert.deepEqual(
      completed.changes.map((change) => change.kind),
      [status === "success" ? "checks-passed" : "checks-finished"],
    );
    assert.deepEqual(evaluatePullRequestWatch(completed.next, result, noRemarks).changes, []);
  });

  it.each([false, true])(
    "a skipped baseline leaves the first real pass actionable (fast wake: %s)",
    (fastWake) => {
      const read = (current: ThreadPullRequestWatch, checks: PullRequestCheck[]) =>
        fastWake
          ? evaluatePullRequestWatchFastWake(
              current,
              { ...detail({ checks }), isDraft: false, readyForReviewAt: STARTED },
              noRemarks,
              0,
            )
          : evaluatePullRequestWatch(current, detail({ checks }), noRemarks);

      const baseline = read(watch({ awaitingBaseline: "all" }), [job("skipped", 1)]);
      assert.deepEqual(baseline.changes, []);
      const completed = read(baseline.next, [job("success", 2)]);
      assert.equal(completed.changes[0]?.kind, "checks-passed");
      assert.deepEqual(read(completed.next, [job("success", 2)]).changes, []);
    },
  );

  it("keeps a neutral-only result quiet", () => {
    const neutral = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [job("neutral", 1)] }),
      noRemarks,
    );
    assert.deepEqual(neutral.changes, []);
    assert.isFalse(neutral.next.passed);
  });

  it.each(["success", "failure"] as const)(
    "wakes once for a rerun that ends in %s again",
    (status) => {
      const read = (current: ThreadPullRequestWatch, checks: PullRequestCheck[]) =>
        evaluatePullRequestWatch(current, detail({ checks }), noRemarks);
      const first = read(watch(), [job(status, 1)]);
      const rerun = read(first.next, [job(status, 1, 1, 2)]);
      assert.equal(rerun.changes[0]?.kind, first.changes[0]?.kind);
      const restored = decodeWatch(encodeWatch(rerun.next));
      const running = read(restored, [job(status, 1, 1, 2), job("pending", 1, 2, 2)]);
      assert.deepEqual(running.changes, []);
      const laterJob = read(running.next, [job(status, 1, 1, 2), job(status, 1, 2, 2)]);
      assert.deepEqual(laterJob.changes, []);
      const newRun = read(laterJob.next, [job(status, 2)]);
      assert.equal(newRun.changes[0]?.kind, first.changes[0]?.kind);
      assert.deepEqual(read(newRun.next, [job(status, 2)]).changes, []);
      assert.deepEqual(
        evaluatePullRequestWatch(
          newRun.next,
          detail({ headSha: "bbbbbbbbbb", checks: [job(status, 2)] }),
          noRemarks,
        ).changes,
        newRun.changes,
      );
    },
  );

  it.each([
    ["Forgejo check", "https://forgejo.test/o/r/actions/runs/7/jobs/2"],
    ["GitHub commit status", `${run(7)}/job/2`],
  ])("preserves retry wakes without an attempt number for a %s", (_, url) => {
    const retries = [
      ["failure", "failure", ["checks-finished"]],
      ["failure", "success", ["checks-passed"]],
      ["success", "success", []],
      ["success", "failure", ["checks-finished"]],
    ] as const;
    for (const fastWake of [false, true]) {
      for (const [before, after, expected] of retries) {
        let current = watch();
        const read = (status: PullRequestCheck["status"]) => {
          const snapshot = detail({ checks: [{ ...check("ci", status), url }] });
          const result = fastWake
            ? evaluatePullRequestWatchFastWake(
                current,
                { ...snapshot, isDraft: false },
                noRemarks,
                0,
              )
            : evaluatePullRequestWatch(current, snapshot, noRemarks);
          current = decodeWatch(encodeWatch(result.next));
          return result.changes.map((change) => change.kind);
        };
        assert.deepEqual(read(before), [
          before === "failure" ? "checks-finished" : "checks-passed",
        ]);
        assert.deepEqual(read("pending"), []);
        assert.deepEqual(read(after), [...expected]);
        assert.deepEqual(read(after), []);
      }
    }
  });

  const readJobs = (fastWake: boolean) => {
    let current = watch();
    return (lint: PullRequestCheck, test: PullRequestCheck) => {
      const snapshot = detail({ checks: [lint, test] });
      const result = fastWake
        ? evaluatePullRequestWatchFastWake(current, { ...snapshot, isDraft: false }, noRemarks, 0)
        : evaluatePullRequestWatch(current, snapshot, noRemarks);
      current = decodeWatch(encodeWatch(result.next));
      return result.changes.map((change) => change.kind);
    };
  };
  const status = (name: string, state: PullRequestCheck["status"]) => ({
    ...check(name, state),
    url: `${run(7)}/job/${name}`,
  });

  it.each([false, true])(
    "reports a different failing job on retry without attempt numbers (fast wake: %s)",
    (fastWake) => {
      const read = readJobs(fastWake);
      assert.deepEqual(read(status("lint", "failure"), status("test", "success")), [
        "checks-finished",
      ]);
      assert.deepEqual(read(status("lint", "success"), status("test", "pending")), []);
      assert.deepEqual(read(status("lint", "success"), status("test", "failure")), [
        "checks-finished",
      ]);
      assert.deepEqual(read(status("lint", "success"), status("test", "failure")), []);
    },
  );

  it("reports a failure after skipped checks even when its peer finishes last", () => {
    const read = readJobs(false);
    const failed = status("lint", "failure");
    const passed = status("test", "success");
    assert.deepEqual(read(failed, passed), ["checks-finished"]);
    assert.deepEqual(read(status("lint", "skipped"), status("test", "neutral")), []);
    assert.deepEqual(read(failed, status("test", "pending")), []);
    assert.deepEqual(read(failed, passed), ["checks-finished"]);
    assert.deepEqual(read(failed, passed), []);
  });

  it("only deduplicates jobs with a known attempt in a shared run", () => {
    const read = readJobs(true);
    const failed = status("test", "failure");
    assert.deepEqual(read(job("failure", 7, 1, 2), status("test", "success")), ["checks-finished"]);
    assert.deepEqual(read(job("pending", 7, 1, 2), failed), []);
    assert.deepEqual(read(job("failure", 7, 1, 2), failed), ["checks-finished"]);
    assert.deepEqual(read(job("pending", 7, 1, 2), failed), []);
    assert.deepEqual(read(job("failure", 7, 1, 2), failed), []);
    assert.deepEqual(read(job("failure", 7, 1, 3), failed), ["checks-finished"]);
    assert.deepEqual(read(job("failure", 7, 1, 3), failed), []);
  });

  it("keeps a known failed attempt quiet while a later job is pending", () => {
    const original = job("failure", 1, 1, 2);
    const read = (current: ThreadPullRequestWatch, checks: PullRequestCheck[]) =>
      evaluatePullRequestWatch(decodeWatch(encodeWatch(current)), detail({ checks }), noRemarks);

    const failed = read(watch(), [original]);
    assert.equal(failed.changes[0]?.kind, "checks-finished");
    const running = read(failed.next, [
      { ...original, status: "pending" },
      job("pending", 1, 2, 2),
    ]);
    assert.deepEqual(running.changes, []);
    const finished = [original, job("success", 1, 2, 2)];
    const late = read(running.next, finished);
    assert.deepEqual(late.changes, []);
    assert.deepEqual(read(late.next, finished).changes, []);
  });

  it("recovers a stored watch that already counted skipped jobs as passed", () => {
    const stored = decodeWatch({
      ...watch({ headSha: "aaaaaaaaaa" }),
      passed: true,
      passedChecks: ["job-1"],
      reportedCheckOutcomes: ["passed"],
    });
    const green = detail({ checks: [job("success", 2)] });
    const recovered = evaluatePullRequestWatch(stored, green, noRemarks);
    assert.equal(recovered.changes[0]?.kind, "checks-passed");
    assert.deepEqual(evaluatePullRequestWatch(recovered.next, green, noRemarks).changes, []);
  });

  it("recovers a real result after an older version reads and updates the watch", () => {
    const oldWatch = ThreadPullRequestWatch.mapFields(
      ({ reportedCheckRuns: _runs, ...fields }) => ({
        ...fields,
        reportedCheckOutcomes: Schema.optional(Schema.Array(Schema.Literals(["passed", "failed"]))),
      }),
    );
    const read = Schema.decodeUnknownSync(oldWatch);
    const write = Schema.encodeSync(oldWatch);
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [job("success", 1)] }),
      noRemarks,
    );
    const downgraded = read(encodeWatch(first.next));
    assert.deepEqual(downgraded.reportedCheckOutcomes, ["passed"]);

    // The old evaluator records a skipped-only list as passed.
    const upgraded = decodeWatch(write({ ...downgraded, passedChecks: ["job-2"] }));
    assert.isUndefined(upgraded.reportedCheckRuns);
    const real = detail({ checks: [job("success", 2, 2)] });
    const recovered = evaluatePullRequestWatch(upgraded, real, noRemarks);
    assert.equal(recovered.changes[0]?.kind, "checks-passed");
    assert.deepEqual(evaluatePullRequestWatch(recovered.next, real, noRemarks).changes, []);
  });
});
