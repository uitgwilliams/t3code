// oxlint-disable effecttsgo/node-builtin-import -- osx-sign calls `ignore` synchronously.
import * as NodeFS from "node:fs";
import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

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

export default async function sign(options: SignOptions): Promise<void> {
  const { ignore } = options;
  const skipSealedData: SignOptions["ignore"] = (file) =>
    isSealedDataFile(file) ||
    (typeof ignore === "function"
      ? ignore(file)
      : [ignore ?? []].flat().some((pattern) => file.match(pattern) !== null));
  const selfSignedIdentity = process.env.G3_MAC_SIGN_IDENTITY?.trim();
  if (!selfSignedIdentity) {
    await signApplication({ ...options, batchCodesignCalls: true, ignore: skipSealedData });
    return;
  }
  // The build config passes the ad-hoc identity "-" so electron-builder reaches this hook.
  const optionsForFile = options.optionsForFile;
  const keychain = process.env.G3_MAC_SIGN_KEYCHAIN?.trim() || options.keychain;
  await signApplication({
    ...options,
    ...(keychain ? { keychain } : {}),
    batchCodesignCalls: true,
    ignore: skipSealedData,
    identity: selfSignedIdentity,
    identityValidation: false,
    // Hardened runtime only matters for notarization, which a self-signed build can't get.
    optionsForFile: (filePath, context) => ({
      ...optionsForFile?.(filePath, context),
      hardenedRuntime: false,
    }),
  });
}
