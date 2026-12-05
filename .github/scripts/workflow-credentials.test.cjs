const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { setMobileVersion } = require("./set-mobile-version.cjs");
const { RELEASE_PACKAGE_FILES, setReleaseVersion } = require("./set-release-version.cjs");

const read = (path) => readFileSync(join(__dirname, "..", path), "utf8");

function jobs(path) {
  const body = read(path).split(/^jobs:\n/m)[1];
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const steps = (block) => block.split(/^ {4,6}- /m).slice(1);
const runsProjectCode = (block) =>
  /setup-vp@|setup-ci-deps|eas-local-build|expo-github-action|\b(?:vp|pnpm|npm|npx|eas) /.test(
    block,
  );

test("npm publishing is bound to the environment that admits only main and v* tags", () => {
  const publish = jobs("workflows/release.yml").publish_cli;
  assert.match(publish, /^ {6}id-token: write$/m);
  assert.match(publish, /^ {4}environment: production$/m);
});

test("the web preview gives the Vercel token to the deploy step only, after an install without lifecycle scripts", () => {
  const deploy = jobs("workflows/web-preview.yml").deploy;
  assert.doesNotMatch(deploy.split(/^ {4}steps:\n/m)[0], /secrets\./);
  const withSecrets = steps(deploy).filter((step) => step.includes("secrets."));
  assert.equal(withSecrets.length, 1);
  assert.match(withSecrets[0], /name: Deploy preview/);
  assert.match(deploy, /run-install: \|\n {12}args:\n {14}- --ignore-scripts\n/);
});

const mobileWorkflows = [
  "workflows/mobile-eas-preview.yml",
  "workflows/mobile-eas-preview-build.yml",
  "workflows/mobile-eas-production.yml",
  "workflows/mobile-eas-production-build.yml",
];

for (const path of mobileWorkflows) {
  test(`${path}: no job that installs or builds can push to the repository`, () => {
    for (const [name, block] of Object.entries(jobs(path))) {
      if (/^ {4}uses: /m.test(block)) continue;
      const writes = /contents: write|write-all|record-build-tag|create-github-app-token/.test(
        block,
      );
      assert.match(block, /^ {4}permissions:\n/m, `${name} declares its permissions`);
      assert.ok(!(writes && runsProjectCode(block)), `${name} holds a write token and runs code`);
    }
  });
}

test("the build record is pushed by the record job of each build workflow", () => {
  for (const path of [
    "workflows/mobile-eas-preview-build.yml",
    "workflows/mobile-eas-production-build.yml",
  ]) {
    const { record, ...builds } = jobs(path);
    assert.match(record, /uses: \.\/\.github\/actions\/record-build-tag/);
    assert.match(record, /^ {6}contents: write/m);
    for (const block of Object.values(builds)) assert.match(block, /^ {6}contents: read$/m);
  }
});

test("jobs that push run this workflow's own actions", () => {
  for (const file of mobileWorkflows) {
    for (const [name, block] of Object.entries(jobs(file))) {
      if (!/contents: write|create-github-app-token/.test(block)) continue;
      const jobSteps = steps(block);
      const checkout = jobSteps.findIndex((step) => /^ +ref: .*\b(?:inputs|needs)\./m.test(step));
      if (checkout === -1) continue;
      const local = jobSteps.slice(checkout).filter((step) => /^ +uses: \.\//m.test(step));
      assert.equal(local.length, 0, `${file} ${name} runs a local action from another checkout`);
    }
  }
});

const recordScript = read("actions/record-build-tag/action.yml")
  .split(/^ {6}run: \|\n/m)[1]
  .replace(/^ {8}/gm, "")
  .replace(/^remote=.*$/m, 'remote="$TEST_REMOTE"');

function recordTag(commitOf, failedFetches = 0) {
  const directory = mkdtempSync(join(tmpdir(), "t3-record-tag-"));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    const remote = join(directory, "remote.git");
    const work = join(directory, "work");
    git(directory, "init", "--quiet", "--bare", remote);
    git(directory, "init", "--quiet", "--initial-branch=main", work);
    const commit = (message) => {
      git(
        work,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        message,
      );
      return git(work, "rev-parse", "HEAD");
    };
    const shas = { first: commit("first") };
    shas.head = commit("second");
    git(work, "push", "--quiet", remote, "main");
    git(work, "checkout", "--quiet", "--detach");
    shas.elsewhere = commit("not on main");
    git(work, "push", "--quiet", remote, "HEAD:refs/heads/other");
    git(work, "checkout", "--quiet", "main");
    // The first fetches fail, and the waits between attempts are skipped.
    const bin = join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/bash\nif [ "$1" = fetch ] && [ "$(wc -l < "$FETCHES")" -lt "$FAILED_FETCHES" ]; then echo x >> "$FETCHES"; exit 1; fi\nexec "$REAL_GIT" "$@"\n`,
    );
    writeFileSync(join(bin, "sleep"), "#!/bin/bash\n");
    chmodSync(join(bin, "git"), 0o755);
    chmodSync(join(bin, "sleep"), 0o755);
    writeFileSync(join(directory, "fetches"), "");
    const result = spawnSync("bash", ["-c", recordScript], {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        REAL_GIT: execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
        FETCHES: join(directory, "fetches"),
        FAILED_FETCHES: String(failedFetches),
        HOME: directory,
        TEST_REMOTE: remote,
        GITHUB_REF: "refs/heads/main",
        TAG: "build/1",
        MESSAGE: "",
        REPLACE: "false",
        COMMIT: commitOf(shas),
      },
    });
    const tagged = git(directory, "ls-remote", remote, "refs/tags/build/1").split(/\s/)[0];
    return { status: result.status, tagged, shas };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the build record tags the named commit only when it is on the workflow's ref", () => {
  const onRef = recordTag((shas) => shas.first);
  assert.deepEqual([onRef.status, onRef.tagged], [0, onRef.shas.first]);
  const retried = recordTag((shas) => shas.first, 2);
  assert.deepEqual([retried.status, retried.tagged], [0, retried.shas.first]);
  assert.equal(recordTag((shas) => shas.first, 3).status, 1);
  const head = recordTag(() => "");
  assert.deepEqual([head.status, head.tagged], [0, head.shas.head]);
  for (const commitOf of [(shas) => shas.elsewhere, () => "main", () => "0".repeat(40)]) {
    const refused = recordTag(commitOf);
    assert.deepEqual([refused.status, refused.tagged], [1, ""]);
  }
});

test("the store build record job runs the workflow's own action and passes the built commit as data", () => {
  const { record } = jobs("workflows/mobile-eas-production-build.yml");
  assert.doesNotMatch(record, /^ +ref: /m);
  assert.match(record, /^ {10}commit: \$\{\{ inputs\.sha \}\}$/m);
});

test("release deploys give the Vercel token to the deploy step only", () => {
  const all = jobs("workflows/release.yml");
  for (const name of ["build_web", "build_marketing"]) {
    assert.doesNotMatch(all[name].split(/^ {4}steps:\n/m)[0], /secrets\.VERCEL/);
    const withToken = steps(all[name]).filter((step) => step.includes("secrets.VERCEL_TOKEN"));
    assert.equal(withToken.length, 1);
    assert.match(withToken[0], /name: Build staged deployment/);
  }
});

test("the version override token covers this repository only", () => {
  const { version, production } = jobs("workflows/mobile-eas-production.yml");
  const mint = steps(version).find((step) => step.includes("create-github-app-token"));
  assert.doesNotMatch(mint, /^\s+(?:owner|repositories):/m);
  assert.match(mint, /^\s+permission-contents: write$/m);
  assert.doesNotMatch(production, /RELEASE_APP|create-github-app-token/);
});

test("the release version bump is pushed by a job that installs nothing, with a token for this repository only", () => {
  const { finalize } = jobs("workflows/release.yml");
  const mint = steps(finalize).find((step) => step.includes("create-github-app-token"));
  assert.doesNotMatch(mint, /^\s+(?:owner|repositories):/m);
  assert.match(mint, /^\s+permission-contents: write$/m);
  assert.ok(!runsProjectCode(finalize), "finalize holds a write token and runs code");
  assert.match(finalize, /run: node \.github\/scripts\/set-release-version\.cjs /);
});

test("the Vite+ toolchain is cached before the job installs or runs project code", () => {
  const names = Array.from(
    read("actions/setup-ci-deps/action.yml").matchAll(
      /^ {4}- name: (.+)\n(?: {6}.*\n)*? {6}uses: (\S+)|^ {4}- name: (.+)$/gm,
    ),
    (match) => ({ name: match[1] ?? match[3], uses: match[2] ?? "" }),
  );
  const index = (name) => names.findIndex((step) => step.name === name);
  assert.match(names[index("Restore Vite+")].uses, /^actions\/cache\/restore@/);
  assert.match(names[index("Save Vite+")].uses, /^actions\/cache\/save@/);
  assert.ok(index("Save Vite+") < index("Resolve pnpm store"));
  assert.ok(index("Save Vite+") < index("Install dependencies"));
  // The combined action saves at the end of the job, after everything ran.
  assert.ok(names.every((step) => !step.uses.startsWith("actions/cache@")));
});

const forkPreview = jobs("workflows/mobile-eas-preview-fork.yml");
const forkPreviewScript = (id) =>
  new (Object.getPrototypeOf(async () => {}).constructor)(
    "github",
    "context",
    "core",
    steps(forkPreview.request)
      .find((step) => step.startsWith(`id: ${id}\n`))
      .split(/^ {10}script: \|\n/m)[1]
      .split(/^ {0,11}\S/m)[0]
      .replace(/^ {12}/gm, ""),
  );
const consume = forkPreviewScript("consume");
const pin = forkPreviewScript("pin");
const forkPreviewEnvironment = /^ {10}ENVIRONMENT: (\S+)$/m.exec(forkPreview.request)[1];

test("a fork preview is requested by a job that reads no secrets and checks out nothing", () => {
  const { request } = forkPreview;
  assert.doesNotMatch(request, /secrets\.|actions\/checkout|^ {4}environment:/m);
  assert.ok(!runsProjectCode(request), "request runs project code");
  assert.match(request, /^ {6}sha: \$\{\{ steps\.pin\.outputs\.sha \}\}$/m);
  const pinStep = steps(request).find((step) => step.startsWith("id: pin\n"));
  assert.match(pinStep, /^ {8}if: steps\.consume\.outputs\.consumed == 'true'$/m);
});

test("every fork preview job that reads a secret or runs the PR's code waits in the environment and builds the requested commit", () => {
  const { request: _request, comment, ...gated } = forkPreview;
  assert.deepEqual(Object.keys(gated), ["preview", "android-build", "ios-build"]);
  for (const [name, block] of Object.entries(gated)) {
    assert.match(block, /^ {4}needs: (?:request|\[request, preview\])$/m, name);
    assert.ok(
      block.includes(`\n    environment:\n      name: ${forkPreviewEnvironment}\n`),
      `${name} waits in ${forkPreviewEnvironment}`,
    );
    assert.doesNotMatch(block, /github\.event\.pull_request\.head/, name);
    const refs = Array.from(block.matchAll(/^ {10}ref: (.+)$/gm), (match) => match[1]);
    assert.deepEqual(refs, ["${{ needs.request.outputs.sha }}"], name);
    const jobSteps = steps(block);
    assert.match(jobSteps[0], /^name: Confirm the PR is still open\n/, name);
    assert.ok(jobSteps.findIndex((step) => /secrets\.|actions\/checkout/.test(step)) > 0, name);
  }
  assert.match(gated.preview, /^ {4}if: needs\.request\.outputs\.sha != ''$/m);
  assert.doesNotMatch(comment, /secrets\.|^ +ref: |github\.event\.pull_request\.head/m);
});

async function runPin(environment, sha = "a".repeat(40)) {
  const outputs = {};
  const written = { comments: [], summary: "", failed: "" };
  await pin(
    {
      async request(route, params) {
        assert.equal(route, "GET /repos/{owner}/{repo}/environments/{environment_name}");
        assert.equal(params.environment_name, forkPreviewEnvironment);
        if (!environment) throw Object.assign(new Error("missing"), { status: 404 });
        return { data: environment };
      },
      rest: { issues: { createComment: async ({ body }) => written.comments.push(body) } },
    },
    {
      repo: { owner: "example", repo: "app" },
      serverUrl: "https://github.example",
      runId: 99,
      payload: { sender: { login: "labeler" }, pull_request: { number: 7, head: { sha } } },
    },
    {
      setFailed: (message) => (written.failed = message),
      setOutput: (name, value) => (outputs[name] = value),
      summary: {
        addRaw(text) {
          written.summary += text;
          return this;
        },
        async write() {},
      },
    },
  );
  return { outputs, ...written };
}

test("a fork preview request names the commit where the reviewer reads it", async () => {
  process.env.ENVIRONMENT = forkPreviewEnvironment;
  const sha = "a".repeat(40);
  const reviewers = { type: "required_reviewers", reviewers: [{ type: "Team" }] };
  const named = await runPin({ protection_rules: [{ type: "branch_policy" }, reviewers] });
  assert.deepEqual(named.outputs, { sha });
  assert.equal(named.failed, "");
  assert.deepEqual(named.comments, [named.summary]);
  assert.ok(named.summary.includes(`https://github.example/example/app/pull/7/commits/${sha}`));
  assert.ok(named.summary.includes("https://github.example/example/app/actions/runs/99"));
  // Quoted, or YAML would end the title at the " #".
  assert.match(
    read("workflows/mobile-eas-preview-fork.yml"),
    /^run-name: "\$\{\{ .*format\('Mobile preview of #\{0\} at \{1\}', github\.event\.pull_request\.number, github\.event\.pull_request\.head\.sha\) \|\| '' \}\}"$/m,
  );
});

test("a fork preview request builds nothing unless the environment has required reviewers", async () => {
  process.env.ENVIRONMENT = forkPreviewEnvironment;
  for (const environment of [
    undefined,
    {},
    { protection_rules: [] },
    { protection_rules: [{ type: "branch_policy" }, { type: "wait_timer", wait_timer: 5 }] },
    { protection_rules: [{ type: "required_reviewers", reviewers: [] }] },
  ]) {
    const refused = await runPin(environment);
    assert.deepEqual([refused.outputs, refused.comments, refused.summary], [{}, [], ""]);
    assert.match(refused.failed, /no required reviewers/);
  }
  const noCommit = await runPin(
    { protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }] },
    "main",
  );
  assert.deepEqual([noCommit.outputs, noCommit.comments], [{}, []]);
  assert.match(noCommit.failed, /no head commit/);
});

async function runConsume(permission, removeStatus, removed = []) {
  const outputs = {};
  await consume(
    {
      rest: {
        repos: {
          async getCollaboratorPermissionLevel({ username }) {
            assert.equal(username, "labeler");
            if (permission === undefined) throw Object.assign(new Error("denied"), { status: 403 });
            return { data: { permission } };
          },
        },
        issues: {
          async removeLabel(params) {
            if (removeStatus) throw Object.assign(new Error("gone"), { status: removeStatus });
            removed.push(params.name);
          },
        },
      },
    },
    {
      repo: { owner: "example", repo: "app" },
      payload: {
        sender: { login: "labeler" },
        label: { name: "deploy" },
        pull_request: { number: 7 },
      },
    },
    { info() {}, warning() {}, setOutput: (name, value) => (outputs[name] = value) },
  );
  return { outputs, removed };
}

for (const [permission, consumed] of [
  ["admin", "true"],
  ["maintain", "true"],
  ["write", "true"],
  ["triage", "false"],
  ["read", "false"],
  ["none", "false"],
]) {
  test(`a fork preview label from ${permission} access is removed and ${consumed === "true" ? "builds" : "builds nothing"}`, async () => {
    assert.deepEqual(await runConsume(permission), {
      outputs: { consumed },
      removed: ["deploy"],
    });
  });
}

test("a fork preview label is removed even when the access lookup fails", async () => {
  const removed = [];
  await assert.rejects(runConsume(undefined, undefined, removed), { status: 403 });
  assert.deepEqual(removed, ["deploy"]);
});

test("a fork preview label removed before the run builds nothing", async () => {
  assert.deepEqual(await runConsume("admin", 404), { outputs: { consumed: "false" }, removed: [] });
});

test("a version override rewrites only the app version", () => {
  const config = read("../apps/mobile/app.config.ts");
  const next = setMobileVersion(config, "9.8.7");
  assert.match(next, /^ {2}version: repoEnv\.T3CODE_MOBILE_VERSION \?\? "9\.8\.7",$/m);
  assert.equal(setMobileVersion(next, "9.8.7"), next);
  assert.deepEqual(
    next.split("\n").filter((line, index) => line !== config.split("\n")[index]).length,
    1,
  );
  for (const version of ["", "1", "1.2.3.4", "1.2-beta", '1.2", extra: "x']) {
    assert.throws(() => setMobileVersion(config, version), /two or three dot-separated integers/);
  }
  assert.throws(() => setMobileVersion("export default {};", "1.2.3"), /Could not update/);
});

test("a release version bump rewrites only the version of each release manifest", () => {
  const listed = /releasePackageFiles = \[\n([^\]]+)\]/.exec(
    read("../scripts/lib/tagged-source-version.ts"),
  )[1];
  assert.deepEqual(
    RELEASE_PACKAGE_FILES,
    Array.from(listed.matchAll(/"([^"]+)"/g), (m) => m[1]),
  );
  for (const file of RELEASE_PACKAGE_FILES) {
    const manifest = read(`../${file}`);
    const next = setReleaseVersion(manifest, "98.7.6");
    assert.equal(JSON.parse(next).version, "98.7.6");
    assert.deepEqual(
      { ...JSON.parse(next), version: "" },
      { ...JSON.parse(manifest), version: "" },
    );
    assert.equal(setReleaseVersion(next, "98.7.6"), next);
    assert.deepEqual(
      next.split("\n").filter((line, index) => line !== manifest.split("\n")[index]).length,
      1,
    );
  }
  for (const version of ["", "1", "1.2", "v1.2.3", '1.2.3", "x": "y']) {
    assert.throws(() => setReleaseVersion('{\n  "version": "1.0.0"\n}\n', version), /Invalid/);
  }
  assert.equal(
    setReleaseVersion('{\n  "version": "1.0.0"\n}\n', "1.2.3-rc.1"),
    '{\n  "version": "1.2.3-rc.1"\n}\n',
  );
  assert.throws(() => setReleaseVersion('{\n  "name": "x"\n}\n', "1.2.3"), /exactly one/);
});

const g3ReleaseJobs = jobs("workflows/g3-release.yml");
const g3CreateDraftScript = steps(g3ReleaseJobs.publish)
  .find((step) => step.startsWith("name: Create release draft\n"))
  .split(/^ {8}run: \|\n/m)[1]
  .replace(/^ {10}/gm, "");

function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

const g3Version = "0.1.14-nightly.20261204.1000024";
const g3Tag = `v${g3Version}`;
const g3Ref = "a".repeat(40);
const linuxName = `t3-${g3Version}-linux-x64.tar.gz`;
const macName = `t3-${g3Version}-darwin-arm64.tar.gz`;
const linuxBytes = "linux-archive-v1\n";
const linuxSums = `${sha256Hex(linuxBytes)}  ${linuxName}\n`;
const combinedSums = `${linuxSums}${sha256Hex("mac")}  ${macName}\n`;

function asset(id, name, content) {
  return { id, name, content, state: "uploaded", digest: `sha256:${sha256Hex(content)}` };
}

function draft(...assets) {
  return { id: 42, tag_name: g3Tag, target_commitish: g3Ref, draft: true, assets };
}

function runG3PublishDraft({
  release,
  linuxArchiveBytes = linuxBytes,
  publishAfterList = false,
  publishAfterUploadCount = null,
  publishBeforeDelete = false,
  failSumsUpload = false,
  trace = false,
}) {
  const directory = mkdtempSync(join(tmpdir(), "t3-g3-publish-"));
  try {
    const bin = join(directory, "bin");
    const assetsDir = join(directory, "release-assets");
    const runnerTemp = join(directory, "runner-temp");
    mkdirSync(bin);
    mkdirSync(assetsDir);
    mkdirSync(runnerTemp);
    writeFileSync(join(assetsDir, linuxName), linuxArchiveBytes);
    writeFileSync(join(assetsDir, "SHA256SUMS"), `${sha256Hex(linuxArchiveBytes)}  ${linuxName}\n`);

    const statePath = join(directory, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        releases: release ? [release] : [],
        mutations: [],
        nextAssetId: Math.max(499, ...(release?.assets ?? []).map((a) => a.id)) + 1,
        uploadCount: 0,
        publishBeforeDelete,
        failSumsUpload,
        publishAfterList,
        publishAfterUploadCount,
      }),
    );

    const mockGh = `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const statePath = process.env.MOCK_STATE;
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const sha = (buf) => "sha256:" + crypto.createHash("sha256").update(buf).digest("hex");
const args = process.argv.slice(2);
if (args.some((arg) => arg.includes(process.env.GH_TOKEN))) throw Error("token in argv");

if (args[0] === "api" && args[1] === "-X" && args[2] === "POST" && args[3].endsWith("/releases")) {
  const fields = {};
  for (let i = 4; i < args.length; i++) {
    if (args[i] === "-F" || args[i] === "-f") {
      const [key, value] = args[++i].split("=");
      fields[key] = value;
    }
  }
  state.releases.push({ id: 99, tag_name: fields.tag_name, target_commitish: fields.target_commitish, draft: fields.draft === "true", assets: [] });
  state.mutations.push({ op: "create-release" });
  save();
  process.stdout.write("99");
  process.exit(0);
}
if (args[0] === "api") {
  let method = "GET";
  let accept = "";
  let endpoint = "";
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "-X" || args[i] === "--method") { method = args[++i]; continue; }
    if (args[i] === "-H") { accept = args[++i]; continue; }
    if (args[i] === "--jq") { i++; continue; }
    if (args[i] === "--paginate") continue;
    endpoint = args[i];
  }
  if (endpoint.includes("/git/matching-refs/tags/")) {
    process.stdout.write("");
    process.exit(0);
  }
  if (endpoint.includes("/releases?per_page=")) {
    const out = JSON.stringify(state.releases);
    if (state.publishAfterList && state.releases[0]) {
      state.releases[0].draft = false;
      save();
    }
    process.stdout.write(out);
    process.exit(0);
  }
  const byId = /\\/releases\\/(\\d+)$/.exec(endpoint);
  if (byId && method === "GET") {
    const rel = state.releases.find((r) => String(r.id) === byId[1]);
    if (!rel) process.exit(1);
    process.stdout.write(JSON.stringify(rel));
    process.exit(0);
  }
  const assetMatch = /\\/releases\\/assets\\/(\\d+)$/.exec(endpoint);
  if (assetMatch && method === "DELETE") {
    const rel = state.releases.find((r) => r.assets.some((a) => String(a.id) === assetMatch[1]));
    if (state.publishBeforeDelete) rel.draft = false;
    state.mutations.push({ op: "delete-asset", assetId: Number(assetMatch[1]), draftAtCall: rel?.draft });
    if (rel) rel.assets = rel.assets.filter((a) => String(a.id) !== assetMatch[1]);
    save();
    process.exit(0);
  }
  if (assetMatch && method === "GET" && accept.includes("application/octet-stream")) {
    for (const rel of state.releases) {
      const asset = rel.assets.find((a) => String(a.id) === assetMatch[1]);
      if (asset) {
        process.stdout.write(asset.content ?? "");
        process.exit(0);
      }
    }
    process.exit(1);
  }
  process.stderr.write("unexpected gh api call: " + args.join(" ") + "\\n");
  process.exit(1);
}

if (args[0] === "release" && args[1] === "create") {
  const tagArg = args[2];
  const files = [];
  for (let i = 3; i < args.length; i++) {
    if (args[i] === "--target" || args[i] === "--title" || args[i] === "--notes") { i++; continue; }
    if (args[i].startsWith("-")) continue;
    files.push(args[i]);
  }
  const assets = files.map((file) => {
    const content = fs.readFileSync(file, "utf8");
    return { id: state.nextAssetId++, name: path.basename(file), state: "uploaded", digest: sha(content), content };
  });
  state.releases.push({ id: 99, tag_name: tagArg, draft: true, target_commitish: process.env.REF, assets });
  state.mutations.push({ op: "gh-release-create", tag: tagArg, draft: true, files: files.map((f) => path.basename(f)) });
  save();
  process.exit(0);
}

process.stderr.write("unexpected gh call: " + args.join(" ") + "\\n");
process.exit(1);
`;

    const mockCurl = `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const statePath = process.env.MOCK_STATE;
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const sha = (buf) => "sha256:" + crypto.createHash("sha256").update(buf).digest("hex");
const args = process.argv.slice(2);
if (args.some((arg) => arg.includes(process.env.GH_TOKEN))) throw Error("token in argv");
const stdin = fs.readFileSync(0, "utf8");
if (!stdin.includes("Authorization: Bearer test-token")) {
  process.stderr.write("missing auth header on stdin\\n");
  process.exit(1);
}
let filePath = "";
let url = "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--data-binary") { filePath = args[++i].replace(/^@/, ""); continue; }
  if (args[i] === "-o" || args[i] === "-X" || args[i] === "-H" || args[i] === "--config") { i++; continue; }
  if (args[i].startsWith("http")) url = args[i];
}
const match = /\\/releases\\/(\\d+)\\/assets\\?name=([^&]+)$/.exec(url);
if (!match) {
  process.stderr.write("unexpected curl url: " + url + "\\n");
  process.exit(1);
}
const relId = Number(match[1]);
const name = match[2];
const content = fs.readFileSync(filePath, "utf8");
const rel = state.releases.find((r) => r.id === relId);
if (!rel || rel.assets.some((a) => a.name === name)) process.exit(22);
if (state.failSumsUpload && name === "SHA256SUMS") process.exit(22);
state.mutations.push({ op: "curl-upload", releaseId: relId, name, draftAtCall: rel?.draft });
if (rel) {
  rel.assets.push({ id: state.nextAssetId++, name, state: "uploaded", digest: sha(content), content });
}
state.uploadCount++;
if (state.publishAfterUploadCount !== null && state.uploadCount >= state.publishAfterUploadCount && rel) {
  rel.draft = false;
}
save();
`;

    writeFileSync(join(bin, "gh"), mockGh);
    writeFileSync(join(bin, "curl"), mockCurl);
    chmodSync(join(bin, "gh"), 0o755);
    chmodSync(join(bin, "curl"), 0o755);

    const result = spawnSync("bash", [trace ? "-xc" : "-c", g3CreateDraftScript], {
      cwd: directory,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GH_TOKEN: "test-token",
        GH_REPO: "uitgwilliams/t3code",
        VERSION: g3Version,
        TAG: g3Tag,
        REF: g3Ref,
        RUNNER_TEMP: runnerTemp,
        MOCK_STATE: statePath,
      },
    });
    const finalState = JSON.parse(readFileSync(statePath, "utf8"));
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      ...finalState,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("g3-release isolates contents: write in a tiny publish job without checkout or project scripts", () => {
  assert.match(g3ReleaseJobs.release, /^ {6}contents: read$/m);
  assert.match(g3ReleaseJobs.publish, /^ {6}contents: write$/m);
  assert.match(g3ReleaseJobs.publish, /^ {4}needs: release$/m);
  assert.doesNotMatch(g3ReleaseJobs.publish, /actions\/checkout/);
  assert.ok(!runsProjectCode(g3ReleaseJobs.publish), "publish must not run project code");
});

test("g3-release leaves a release published after the list request alone", () => {
  const release = draft(asset(1, linuxName, linuxBytes), asset(2, "SHA256SUMS", combinedSums));
  const result = runG3PublishDraft({ release, publishAfterList: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.releases, [{ ...release, draft: false }]);
  assert.deepEqual(result.mutations, []);
});

test("g3-release stops if Mac publishes after Linux uploads its archive", () => {
  const result = runG3PublishDraft({ release: draft(), publishAfterUploadCount: 1 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.releases[0].assets.map((a) => a.name),
    [linuxName],
  );
  assert.equal(result.releases[0].draft, false);
});

test("g3-release refuses a different archive even when Mac can publish immediately before DELETE", () => {
  const release = draft(
    asset(1, linuxName, linuxBytes),
    asset(2, macName, "mac"),
    asset(3, "SHA256SUMS", combinedSums),
  );
  const result = runG3PublishDraft({
    release,
    linuxArchiveBytes: "rebuilt",
    publishBeforeDelete: true,
  });
  assert.deepEqual(result.releases[0].assets, release.assets);
  assert.deepEqual(result.mutations, []);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /release already has a different Linux archive; delete the draft to rebuild/,
  );
});

test("g3-release leaves an existing checksum file to Mac, including on a failed-jobs rerun", () => {
  const release = draft(
    asset(1, linuxName, linuxBytes),
    asset(2, macName, "mac"),
    asset(3, "SHA256SUMS", `${sha256Hex("mac")}  ${macName}\n`),
  );
  const first = runG3PublishDraft({ release, failSumsUpload: true });
  const rerun = runG3PublishDraft({ release: first.releases[0] });
  assert.deepEqual(rerun.releases, [release]);
  assert.deepEqual(first.mutations, []);
  assert.deepEqual(rerun.mutations, []);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(rerun.status, 0, rerun.stderr);
});

test("g3-release cannot install Linux-only checksums after Mac's combined upload failed", () => {
  const release = draft(asset(1, linuxName, linuxBytes), asset(2, macName, "mac"));
  const result = runG3PublishDraft({ release });
  assert.deepEqual(result.releases, [release]);
  assert.deepEqual(result.mutations, []);
  assert.equal(result.status, 1);
});

test("g3-release resumes a partial first upload and keeps the token out of xtrace", () => {
  const first = runG3PublishDraft({ release: draft(), failSumsUpload: true, trace: true });
  assert.notEqual(first.status, 0);
  assert.deepEqual(
    first.releases[0].assets.map((a) => a.name),
    [linuxName],
  );
  const rerun = runG3PublishDraft({ release: first.releases[0], trace: true });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(
    rerun.mutations.map((m) => m.name),
    ["SHA256SUMS"],
  );
  assert.equal(rerun.releases[0].assets[1].content, linuxSums);
  for (const run of [first, rerun]) {
    assert.doesNotMatch(run.stdout + run.stderr, /test-token/);
  }
});

test("g3-release creates a draft with both assets and an identical rerun changes nothing", () => {
  const first = runG3PublishDraft({ release: null });
  assert.equal(first.status, 0, first.stderr);
  const [release] = first.releases;
  assert.equal(release.draft, true);
  assert.equal(release.tag_name, g3Tag);
  assert.equal(release.target_commitish, g3Ref);
  assert.deepEqual(Object.fromEntries(release.assets.map((a) => [a.name, a.content])), {
    [linuxName]: linuxBytes,
    SHA256SUMS: linuxSums,
  });
  const rerun = runG3PublishDraft({ release });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(rerun.releases, [release]);
  assert.deepEqual(rerun.mutations, []);
});
