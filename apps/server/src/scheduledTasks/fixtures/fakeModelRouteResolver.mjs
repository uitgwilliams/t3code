const argv = process.argv.slice(2);

function flagValue(name) {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

const mode = flagValue("--mode") ?? "ok-array";
const providerInstanceId = flagValue("--provider") ?? "codex";
const model = flagValue("--model") ?? "gpt-6-astra";

switch (mode) {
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
