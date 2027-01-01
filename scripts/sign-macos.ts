// oxlint-disable effecttsgo/node-builtin-import -- osx-sign calls `ignore` synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

const haloHelperPath = (app: string) => NodePath.join(app, "Contents", "MacOS", "t3-halo-watch");

const DATA_DIRECTORIES = [
  "/Contents/Resources/server-compile-cache/",
  "/Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets/",
];

// Thin and universal Mach-O magic numbers in either byte order.
const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachO(file: string): boolean {
  const descriptor = NodeFS.openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    return (
      NodeFS.readSync(descriptor, magic, 0, 4, 0) === 4 && MACH_O_MAGICS.has(magic.readUInt32BE())
    );
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

// osx-sign gives every binary-looking file its own timestamped signature. The app's signature
// already seals its resources, so hundreds of data files only cost about 35s per build.
function isSealedDataFile(file: string): boolean {
  return DATA_DIRECTORIES.some((directory) => file.includes(directory)) && !isMachO(file);
}

export function macSigningOptions(
  options: SignOptions,
  env: { readonly G3_MAC_SIGN_IDENTITY?: string; readonly G3_MAC_SIGN_KEYCHAIN?: string },
): SignOptions {
  const { ignore } = options;
  const haloHelper = haloHelperPath(options.app);
  const skipSealedData: SignOptions["ignore"] = (file) =>
    file !== haloHelper &&
    (isSealedDataFile(file) ||
      (typeof ignore === "function"
        ? ignore(file)
        : [ignore ?? []].flat().some((pattern) => file.match(pattern) !== null)));
  const selfSignedIdentity = env.G3_MAC_SIGN_IDENTITY?.trim();
  // The build config passes the ad-hoc identity "-" so electron-builder reaches this hook.
  const keychain = env.G3_MAC_SIGN_KEYCHAIN?.trim() || options.keychain;
  return {
    ...options,
    batchCodesignCalls: true,
    ignore: skipSealedData,
    ...(selfSignedIdentity
      ? {
          identity: selfSignedIdentity,
          identityValidation: false,
          ...(keychain ? { keychain } : {}),
        }
      : {}),
    optionsForFile: (filePath, context) => {
      if (filePath === haloHelper) {
        // osx-sign signs this nested executable before the enclosing app, with its own entitlements.
        return {
          hardenedRuntime: true,
          entitlements: [],
          additionalArguments: ["--identifier", "com.uitgwilliams.g3code.halo-watch"],
          ...(selfSignedIdentity ? { timestamp: "none" } : {}),
        };
      }
      const original = options.optionsForFile?.(filePath, context);
      return selfSignedIdentity ? { ...original, hardenedRuntime: false } : (original ?? {});
    },
  };
}

export default async function sign(options: SignOptions): Promise<void> {
  await signApplication(macSigningOptions(options, process.env));
}
