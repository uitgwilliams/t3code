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
    "src/DOCs.ts",
    "src/LOGs.ts",
    "src/SPECs.ts",
    "src/SNAPs.ts",
    "src/DOCs/Guide.ts",
    "src/HTTPDOCs.ts",
    "src/APILOGs.ts",
    "src/XMLSPECs.ts",
    "src/UISNAPs.tsx",
    "src/v2DOCs.ts",
    "src/APILOG.ts",
    "src/HTTPDOCS.ts",
    "src/XMLSPEC.ts",
    "src/UISNAP.tsx",
    "src/DOcs.ts",
    "src/LOg.ts",
    "src/te\u0301st.ts",
    "src/t\u034fest.ts",
    "src/k\u0301ey.ts",
    "src/lo\u0301g.ts",
    "src/d\u034focs/View.ts",
    "src/t\u00e9st.ts",
    "src/k\u00e9y.ts",
    "src/d\u00f3c.ts",
    "src/t\u200Best.ts",
    "src/k\u200Dey.ts",
    "src/e\u00ADnv.ts",
    "src/l\u200Bog.ts",
    "src/node\u200B_modules/Pkg.ts",
    "src/\u200B.git/View.ts",
    "src/\u202Ets.tset",
    "src/F\u0130XTURE.ts",
    "src/te\u017Ft.ts",
    "src/\u017Fpec.ts",
    "src/\u017Fnap.ts",
    "src/\uFB01xture.ts",
    "src/\uFF54\uFF45\uFF53\uFF54.ts",
    "src/t\u0435st.ts",
    "src/k\u0435y.ts",
    "src/d\u0430ta.ts",
    "src/l\u043Eg.ts",
    "src/d\u043Ec.ts",
    "src/sp\u0435c.ts",
    "src/Café/Logic.ts",
  ])("blocks unsafe names (%j)", (path) => {
    expect(passesPrivateNameBlock(path)).toBe(false);
  });

  it.each([
    "src/Label.tsx",
    "src/Parser.ts",
    "lib/Output-2.js",
    "src/Catalog.ts",
    "src/Dialog.tsx",
    "src/Login.ts",
    "src/Docker.ts",
    "src/Panel ~.ts",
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
