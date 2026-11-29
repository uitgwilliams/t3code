import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

export default async function sign(options: SignOptions): Promise<void> {
  const selfSignedIdentity = process.env.G3_MAC_SIGN_IDENTITY?.trim();
  if (!selfSignedIdentity) {
    await signApplication({ ...options, batchCodesignCalls: true });
    return;
  }
  // The build config passes the ad-hoc identity "-" so electron-builder reaches this hook.
  const optionsForFile = options.optionsForFile;
  await signApplication({
    ...options,
    batchCodesignCalls: true,
    identity: selfSignedIdentity,
    identityValidation: false,
    keychain: process.env.G3_MAC_SIGN_KEYCHAIN?.trim() || options.keychain,
    // Hardened runtime only matters for notarization, which a self-signed build can't get.
    optionsForFile: (filePath, context) => ({
      ...optionsForFile?.(filePath, context),
      hardenedRuntime: false,
    }),
  });
}
