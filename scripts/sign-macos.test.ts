import type { SignOptions } from "@electron/osx-sign";
import { expect, it } from "vite-plus/test";
import { macSigningOptions } from "./sign-macos.ts";

it.each([{}, { G3_MAC_SIGN_IDENTITY: "G3 local identity" }])(
  "keeps Hardened Runtime and an empty entitlement set for the Halo helper",
  (environment) => {
    const app = "/output/G3 Code.app";
    const helper = app + "/Contents/MacOS/t3-halo-watch";
    const upstream: SignOptions = {
      app: app + "/",
      identity: "-",
      ignore: () => true,
      optionsForFile: () => ({
        entitlements: ["com.apple.security.get-task-allow", "com.apple.security.cs.allow-jit"],
        additionalArguments: ["--deep"],
        hardenedRuntime: true,
      }),
    };
    const options = macSigningOptions(upstream, environment);
    const context = { platform: "darwin" } as const;
    expect(options.optionsForFile?.(helper, context)).toMatchObject({
      entitlements: [],
      hardenedRuntime: true,
      additionalArguments: ["--identifier", "com.uitgwilliams.g3code.halo-watch"],
    });
    expect(typeof options.ignore === "function" && options.ignore(helper)).toBe(false);
    expect(options.optionsForFile?.(helper, context)?.timestamp).toBe(
      environment.G3_MAC_SIGN_IDENTITY ? "none" : undefined,
    );
    expect(options.optionsForFile?.(app, context)?.hardenedRuntime).toBe(
      !environment.G3_MAC_SIGN_IDENTITY,
    );
    expect(options.identity).toBe(environment.G3_MAC_SIGN_IDENTITY ?? "-");
  },
);
