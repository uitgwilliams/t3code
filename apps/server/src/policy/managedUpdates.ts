import {
  managedNightlyDeniedMessage,
  managedUpdatesMessage,
  type ManagedPolicyDocument,
} from "@t3tools/contracts/managedPolicy";
import {
  type CliReleaseChannel,
  cliReleaseChannelOf,
  releaseAssetUrl,
  updateFeedFileName,
} from "@t3tools/shared/cliRelease";
import type { EnvironmentUpdateMirror } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { isExactServiceVersion } from "../cloud/serviceProtocol.ts";

class UpdateMirrorReadError extends Schema.TaggedError<UpdateMirrorReadError>()(
  "UpdateMirrorReadError",
  {
    reason: Schema.String,
  },
) {}

/**
 * The update mirror the policy sends updates to, or `undefined` for the public releases. It wins
 * over the environment, which a user can set.
 */
export function managedUpdateMirror(document: ManagedPolicyDocument | undefined) {
  const feedUrl = document?.limits?.updates?.feedUrl;
  return feedUrl === undefined || document === undefined
    ? undefined
    : { organization: document.organization, feedUrl };
}

/**
 * Why the managed policy refuses an update a user or maintainer asked for, or `undefined` when it
 * allows it. Background downloads follow the same limits as explicit requests.
 * Pass `targetChannel` when the caller picks the release; the desktop app gates its own channel.
 */
export function managedUpdateRefusal(
  document: ManagedPolicyDocument | undefined,
  targetChannel?: CliReleaseChannel,
): string | undefined {
  const updates = document?.limits?.updates;
  if (document === undefined || updates === undefined) return undefined;
  if (updates.mode === "off") return managedUpdatesMessage(document.organization);
  if (updates.allowNightly === false && targetChannel !== undefined && targetChannel !== "stable") {
    return managedNightlyDeniedMessage(document.organization);
  }
  return undefined;
}

/** The version an update mirror's feed file for this platform offers on `channel`. */
export const resolveMirrorVersion = Effect.fn("managedUpdates.resolveMirrorVersion")(function* (
  mirror: { readonly organization: string; readonly feedUrl: string },
  channel: CliReleaseChannel,
) {
  if (channel === "preview") {
    return yield* new UpdateMirrorReadError({
      reason: `${mirror.organization}'s update mirror has no preview builds.`,
    });
  }
  const httpClient = yield* HttpClient.HttpClient;
  const fileName = updateFeedFileName(
    channel === "nightly" ? "nightly" : "latest",
    yield* HostProcess.Platform,
    yield* HostProcess.Architecture,
  );
  const url = releaseAssetUrl(mirror.feedUrl, fileName);
  // Not the URL, whose query can hold the mirror's access token.
  const unreadable = new UpdateMirrorReadError({
    reason: `Could not read ${fileName} from ${mirror.organization}'s update mirror.`,
  });
  const body = yield* httpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(() => unreadable),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(unreadable),
    }),
  );
  const { fromYaml } = yield* Effect.promise(() => import("@t3tools/shared/schemaYaml"));
  const { version } = yield* Schema.decodeEffect(
    fromYaml(Schema.Struct({ version: Schema.String })),
  )(body).pipe(Effect.mapError(() => unreadable));
  if (!isExactServiceVersion(version) || cliReleaseChannelOf(version) !== channel) {
    return yield* unreadable;
  }
  return version;
});

export const readUpdateMirror = Effect.fn("managedUpdates.readUpdateMirror")(function* (
  mirror: NonNullable<ReturnType<typeof managedUpdateMirror>>,
  channel: CliReleaseChannel,
) {
  const newestVersion = yield* resolveMirrorVersion(mirror, channel).pipe(
    Effect.timeoutOption("3 seconds"),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  return {
    organization: mirror.organization,
    ...(Option.isNone(newestVersion) ? {} : { newestVersion: newestVersion.value }),
  } satisfies EnvironmentUpdateMirror;
});
