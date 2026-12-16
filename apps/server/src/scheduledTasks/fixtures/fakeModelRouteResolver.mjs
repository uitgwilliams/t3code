const argv = process.argv.slice(2);

function flagValue(name) {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

const mode = flagValue("--mode") ?? "ok-array";
const providerInstanceId = flagValue("--provider") ?? "codex";
const report = flagValue("--role") === "report";
const model = flagValue("--model") ?? (report ? "gpt-6.1-terra" : "gpt-6-astra");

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
          ? { action: "hold", allow: false, ok: false, reasons: ["PRIVATE_CANARY"] }
          : {}),
      }),
    );
    if (argv.includes("--fail-after-output")) process.exitCode = 1;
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
    const customStderr = flagValue("--stderr-text");
    const len = Number(flagValue("--stderr-len") ?? "0");
    const detail =
      customStderr !== undefined ? customStderr : len > 0 ? "e".repeat(len) : "quota exceeded";
    process.stderr.write(`${detail}\n`);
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
