const argv = process.argv.slice(2);

function flagValue(name) {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

const mode = flagValue("--mode") ?? "ok-array";
const providerInstanceId = flagValue("--provider") ?? "codex";
const report = flagValue("--role") === "report";
const model = flagValue("--model") ?? (report ? "gpt-6.1-terra" : "gpt-6-astra");

function writeOptionalStderr() {
  const customStderr = flagValue("--stderr-text");
  const len = Number(flagValue("--stderr-len") ?? "0");
  if (customStderr !== undefined && len > 0) {
    process.stderr.write(`${customStderr} ${"e".repeat(len)}\n`);
    return true;
  }
  if (customStderr !== undefined) {
    process.stderr.write(`${customStderr}\n`);
    return true;
  }
  if (len > 0) {
    process.stderr.write(`${"e".repeat(len)}\n`);
    return true;
  }
  return false;
}

switch (mode) {
  case "router": {
    const role = flagValue("--role");
    if (report && argv.includes("--class")) {
      process.stderr.write("A report takes no class\n");
      process.exitCode = 2;
      break;
    }
    if (argv.includes("--refuse-report")) {
      process.stderr.write("PRIVATE_CANARY report refused\n");
      process.exitCode = 1;
      break;
    }
    writeOptionalStderr();
    process.stdout.write(
      JSON.stringify({
        scheduled_task: flagValue("--scheduled-task"),
        run: flagValue("--response-run") ?? flagValue("--run"),
        role,
        class: flagValue("--class") ?? (report ? null : "standard"),
        target: {
          providerInstanceId,
          model,
          options: [
            { id: "reasoningEffort", value: flagValue("--effort") ?? (report ? "medium" : "high") },
          ],
        },
        ...(argv.includes("--diagnostics")
          ? { action: "run", allow: true, ok: true, reasons: ["PRIVATE_CANARY"] }
          : {}),
      }),
    );
    if (argv.includes("--fail-after-output")) process.exitCode = 1;
    break;
  }
  case "hold": {
    writeOptionalStderr();
    const role = flagValue("--response-role") ?? flagValue("--role");
    const routeClass = flagValue("--response-class") ?? flagValue("--class");
    const detail = flagValue("--detail");
    const payload = {
      ...(argv.includes("--omit-action") ? {} : { action: flagValue("--action") ?? "hold" }),
      ...(argv.includes("--omit-allow") ? {} : { allow: flagValue("--allow") === "true" }),
      ...(argv.includes("--omit-ok") ? {} : { ok: flagValue("--ok") === "true" }),
      ...(argv.includes("--omit-reason")
        ? {}
        : { reason: flagValue("--reason") ?? "quota_exhausted" }),
      ...(detail === undefined ? {} : { detail }),
      scheduled_task: flagValue("--response-task") ?? flagValue("--scheduled-task"),
      run: flagValue("--response-run") ?? flagValue("--run"),
      role,
      ...(routeClass === undefined ? {} : { class: routeClass }),
      ...(argv.includes("--include-target")
        ? {
            target: {
              providerInstanceId,
              model,
              options: [
                {
                  id: "reasoningEffort",
                  value: flagValue("--effort") ?? (report ? "medium" : "high"),
                },
              ],
            },
          }
        : {}),
    };
    process.stdout.write(JSON.stringify(payload));
    break;
  }
  case "ok-array":
    process.stdout.write(
      JSON.stringify({
        ok: true,
        receivedArgs: argv,
        target: {
          providerInstanceId,
          model,
          options: [{ id: "reasoningEffort", value: "high" }],
          driverKind: "codex",
        },
        extraRootKey: "ignored",
      }),
    );
    break;
  case "ok-object":
    process.stdout.write(
      JSON.stringify({
        receivedArgs: argv,
        target: {
          providerInstanceId,
          model,
          options: { effort: "max", thinking: true },
        },
      }),
    );
    break;
  case "ok-no-options":
    process.stdout.write(
      JSON.stringify({
        target: { providerInstanceId, model },
      }),
    );
    break;
  case "nonzero": {
    if (!writeOptionalStderr()) {
      process.stderr.write("quota exceeded\n");
    }
    process.exit(2);
    break;
  }
  case "bad-json":
    process.stdout.write(flagValue("--stdout-text") ?? "{not valid json");
    break;
  case "missing-target":
    process.stdout.write(JSON.stringify({ ok: true }));
    break;
  case "missing-model":
    process.stdout.write(JSON.stringify({ target: { providerInstanceId } }));
    break;
  default:
    process.stderr.write(`unknown mode: ${mode}\n`);
    process.exit(1);
}
