import {
  resolveServerUpdateOffer,
  type ServerUpdateState,
} from "@t3tools/client-runtime/state/server";
import type { ServerConfig } from "@t3tools/contracts/server";
import { cliReleaseChannelOf, newestCliReleaseVersion } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";

export const Release = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
});
type Release = typeof Release.Type;

/** Tags in GitHub's releases Atom feed, newest first. */
export function releasesFromFeed(feed: string): ReadonlyArray<Release> {
  return Array.from(
    feed.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g),
    ([, tag_name = ""]) => ({ tag_name }),
  );
}

/** The newest release on `currentVersion`'s channel when newer; null when current; undefined when none is listed. */
export function newerRelease(
  currentVersion: string,
  releases: ReadonlyArray<Release>,
): string | null | undefined {
  const version = newestCliReleaseVersion(releases, cliReleaseChannelOf(currentVersion));
  if (version === undefined) return undefined;
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}

export function environmentUpdateOffer(
  config: Pick<ServerConfig, "environment" | "updateMirror" | "stagedUpdate"> | null,
  checkedVersion: string | null | undefined,
  state: ServerUpdateState,
) {
  if (config === null) return null;
  const target =
    checkedVersion ?? config.stagedUpdate?.version ?? config.updateMirror?.newestVersion;
  if (target === undefined && config.updateMirror === undefined) return null;
  return resolveServerUpdateOffer(config, target ?? config.environment.serverVersion, state);
}
