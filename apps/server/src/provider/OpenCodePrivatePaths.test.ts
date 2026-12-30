import { describe, expect, it } from "vite-plus/test";
import { isAllowedPrivatePath, passesPrivateNameBlock } from "./OpenCodePrivatePaths.ts";

describe("private export path policy", () => {
  it.each(
    [
      "src/fixture2.ts",
      "src/apikeys.ts",
      "src/unittests/View.ts",
      "src/spec2.ts",
      "src/log1.ts",
    ].flatMap((path) => [path, path.toUpperCase()]),
  )("blocks %s regardless of policy", (path) => {
    expect(
      isAllowedPrivatePath(path, [path.slice(0, path.lastIndexOf("/"))], [path.slice(-3)]),
    ).toBe(false);
  });

  it.each([
    "",
    "/src/Label.tsx",
    "src//Label.tsx",
    "src/./Label.tsx",
    "src/../Label.tsx",
    "src/.GiT/Label.tsx",
    "src/.hidden/Label.tsx",
    "src\\Label.tsx",
    "src/Label\u0085.tsx",
    "src/Label\ud800.tsx",
    "src/Testament.ts",
    "src/Mocks.ts",
    "src/Snapshot.ts",
    "src/Metadata.ts",
    "src/Envoy.ts",
    "src/Keyboard.ts",
    "src/Latest.ts",
    "src/parseSpec.ts",
    "src/sourceSnaps.ts",
    "src/lineLogs.ts",
    "src/markup-Doc.ts",
    "src/Docs/Label.tsx",
    "src/Specs.ts",
    "src/Snap.ts",
    "src/APILog.ts",
    "src/XMLSpec.ts",
    "src/HTTPDocs.ts",
    "src/UISnap.tsx",
    "src/NODE_MODULES/Label.tsx",
  ])("blocks unsafe names (%j)", (path) => {
    expect(passesPrivateNameBlock(path)).toBe(false);
  });

  it.each([
    "src/Label.tsx",
    "src/Parser.ts",
    "lib/Output-2.js",
    "src/Café/Logic.ts",
    "src/HTMLView.tsx",
  ])("allows ordinary names (%s)", (path) => {
    expect(passesPrivateNameBlock(path)).toBe(true);
  });

  it.each([
    ["src/Label.tsx", ["lib", "src"], [".ts", ".tsx"], true],
    ["src/Panel/Label.ts", ["src/Panel"], [".ts"], true],
    ["srcold/Label.tsx", ["src"], [".tsx"], false],
    ["src/Label.tsx", ["src"], [".ts"], false],
    ["src/Label.tsx", ["src/Label.tsx"], [".tsx"], false],
    ["src/Label.tsx", ["src"], [], false],
    ["src/Label.tsx", [], [".tsx"], false],
  ] as const)(
    "requires a whole-part root and exact ending (%s, %j, %j)",
    (path, roots, endings, allowed) => {
      expect(isAllowedPrivatePath(path, roots, endings)).toBe(allowed);
    },
  );
});
