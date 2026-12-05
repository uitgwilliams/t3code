import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { fromYaml } from "@t3tools/shared/schemaYaml";

const LockfileImporterDependency = Schema.Struct({
  specifier: Schema.String,
  version: Schema.String,
});

const LockfileImporter = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, LockfileImporterDependency)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, LockfileImporterDependency)),
});

const LockfilePackageEntryMeta = Schema.Struct({
  resolution: Schema.optional(
    Schema.Struct({
      integrity: Schema.optional(Schema.String),
    }),
  ),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const LockfileSnapshot = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optional: Schema.optional(Schema.Boolean),
  transitivePeerDependencies: Schema.optional(Schema.Array(Schema.String)),
});

const PnpmLockfile = Schema.Struct({
  lockfileVersion: Schema.Union([Schema.String, Schema.Number]),
  settings: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  importers: Schema.optional(Schema.Record(Schema.String, LockfileImporter)),
  packages: Schema.optional(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  ),
  snapshots: Schema.optional(Schema.Record(Schema.String, LockfileSnapshot)),
});
export type PnpmLockfile = typeof PnpmLockfile.Type;

const InstalledPackageManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
});

const ModulesYaml = Schema.Struct({
  hoistedLocations: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
});

const decodeLockfileDocument = Schema.decodeEffect(fromYaml(PnpmLockfile));
const decodePackageEntryMeta = Schema.decodeUnknownOption(LockfilePackageEntryMeta);
const encodeYamlUnknown = Schema.encodeEffect(fromYaml(Schema.Unknown));
const decodeInstalledPackageManifest = Schema.decodeEffect(
  Schema.fromJsonString(InstalledPackageManifest),
);
const decodeModulesYaml = Schema.decodeUnknownOption(fromYaml(ModulesYaml));

export type OptionalPeerExtensions = Readonly<
  Record<
    string,
    Readonly<{
      readonly peerDependenciesMeta: Readonly<
        Record<string, Readonly<{ readonly optional: boolean }>>
      >;
    }>
  >
>;

export interface StageLockfileSource {
  readonly importer: string;
  readonly dependencyNames: ReadonlyArray<string>;
}

export interface LockedPackageTarget {
  readonly depName: string;
  readonly packageName: string;
  readonly version: string;
  readonly packageSpec: string;
  readonly packageKey: string;
  readonly snapshotKey: string;
  readonly patchHash: string | undefined;
}

export interface StageLockfilePlan {
  readonly directDependencies: Record<string, string>;
  readonly devDependencies: Record<string, string>;
  readonly directTargets: ReadonlyMap<string, LockedPackageTarget>;
  readonly stageOverrides: Record<string, string>;
  readonly stagePatchedDependencies: Record<string, string>;
  readonly expectedPatchHashes: ReadonlyMap<string, string>;
  readonly versionsByPackage: ReadonlyMap<string, ReadonlySet<string>>;
  readonly requiredEdgesBySnapshot: ReadonlyMap<string, ReadonlyMap<string, LockedPackageTarget>>;
  readonly optionalEdgesBySnapshot: ReadonlyMap<string, ReadonlyMap<string, LockedPackageTarget>>;
  readonly requiredEdgesByParentKey: ReadonlyMap<string, ReadonlyMap<string, LockedPackageTarget>>;
  readonly optionalEdgesByParentKey: ReadonlyMap<string, ReadonlyMap<string, LockedPackageTarget>>;
  readonly integrityByPackageKey: ReadonlyMap<string, string>;
  readonly lockfileYaml: string;
}

export class StageLockfileParseError extends Schema.TaggedError<StageLockfileParseError>()(
  "StageLockfileParseError",
  { lockfilePath: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `Could not parse ${this.lockfilePath}: ${this.detail}`;
  }
}

export class StageLockfileResolutionError extends Schema.TaggedError<StageLockfileResolutionError>()(
  "StageLockfileResolutionError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `Could not resolve staged dependencies from pnpm-lock.yaml: ${this.detail}`;
  }
}

export class StageLockfileMismatchError extends Schema.TaggedError<StageLockfileMismatchError>()(
  "StageLockfileMismatchError",
  { stageDir: Schema.String, mismatches: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return [
      `Staged runtime dependencies in ${this.stageDir} do not match pnpm-lock.yaml:`,
      ...this.mismatches.map((mismatch) => `  - ${mismatch}`),
    ].join("\n");
  }
}

interface ParsedLockedPackageRef {
  readonly depName: string;
  readonly packageName: string;
  readonly version: string;
  readonly packageSpec: string;
  readonly packageKey: string;
  readonly origRef: string;
  readonly origSnapshotKey: string;
  readonly cleanRef: string;
  readonly cleanSnapshotKey: string;
  readonly patchHash: string | undefined;
}

function splitYamlDocuments(source: string): ReadonlyArray<string> {
  return source
    .split(/^---[ \t]*\r?$/m)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0 && chunk !== "...");
}

function splitSuffixTokens(rawRef: string): {
  readonly base: string;
  readonly tokens: ReadonlyArray<string>;
} {
  const firstParen = rawRef.indexOf("(");
  if (firstParen === -1) return { base: rawRef, tokens: [] };
  const base = rawRef.slice(0, firstParen);
  const tokens: Array<string> = [];
  let depth = 0;
  let tokenStart = -1;
  for (let i = firstParen; i < rawRef.length; i += 1) {
    const ch = rawRef[i];
    if (ch === "(") {
      if (depth === 0) tokenStart = i + 1;
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && tokenStart >= 0) {
        tokens.push(rawRef.slice(tokenStart, i));
        tokenStart = -1;
      }
    }
  }
  return { base, tokens };
}

function peerTokenPackageName(token: string): string | undefined {
  if (token.startsWith("patch_hash=")) return undefined;
  const firstParen = token.indexOf("(");
  const head = firstParen === -1 ? token : token.slice(0, firstParen);
  const atIndex = head.indexOf("@", 1);
  return atIndex > 0 ? head.slice(0, atIndex) : undefined;
}

function stripExcludedPeerTokens(
  rawRef: string,
  excludedPeers: ReadonlySet<string>,
): { readonly cleanRef: string; readonly patchHash: string | undefined } {
  const { base, tokens } = splitSuffixTokens(rawRef);
  let patchHash: string | undefined;
  const kept: Array<string> = [];
  for (const token of tokens) {
    if (token.startsWith("patch_hash=")) {
      patchHash = token.slice("patch_hash=".length);
      kept.push(token);
      continue;
    }
    const peerName = peerTokenPackageName(token);
    if (peerName !== undefined && excludedPeers.has(peerName)) {
      continue;
    }
    kept.push(token);
  }
  const cleanRef =
    kept.length === 0 ? base : `${base}${kept.map((token) => `(${token})`).join("")}`;
  return { cleanRef, patchHash };
}

function excludedPeersForPackage(
  packageName: string,
  optionalPeerExtensions: OptionalPeerExtensions | undefined,
): ReadonlySet<string> {
  const meta = optionalPeerExtensions?.[packageName]?.peerDependenciesMeta;
  if (!meta) return new Set();
  return new Set(
    Object.entries(meta)
      .filter(([, entry]) => entry.optional)
      .map(([peerName]) => peerName),
  );
}

function parseLockedPackageRef(
  depName: string,
  rawRef: string,
  optionalPeerExtensions?: OptionalPeerExtensions,
): Effect.Effect<ParsedLockedPackageRef, StageLockfileResolutionError> {
  const { base } = splitSuffixTokens(rawRef);
  if (base.startsWith("link:") || base.startsWith("workspace:") || base.startsWith("file:")) {
    return Effect.fail(
      new StageLockfileResolutionError({
        detail: `Dependency '${depName}' resolved to non-registry spec '${rawRef}', which cannot be staged from pnpm-lock.yaml.`,
      }),
    );
  }
  const aliasSeparator = base.indexOf("@", 1);
  if (aliasSeparator > 0) {
    const packageName = base.slice(0, aliasSeparator);
    const version = base.slice(aliasSeparator + 1);
    if (!packageName || !version) {
      return Effect.fail(
        new StageLockfileResolutionError({
          detail: `Invalid aliased lockfile reference '${rawRef}' for '${depName}'.`,
        }),
      );
    }
    const excludedPeers = excludedPeersForPackage(packageName, optionalPeerExtensions);
    const { cleanRef, patchHash } = stripExcludedPeerTokens(rawRef, excludedPeers);
    return Effect.succeed({
      depName,
      packageName,
      version,
      packageSpec: `npm:${packageName}@${version}`,
      packageKey: `${packageName}@${version}`,
      origRef: rawRef,
      origSnapshotKey: rawRef,
      cleanRef,
      cleanSnapshotKey: cleanRef,
      patchHash,
    });
  }
  if (!base) {
    return Effect.fail(
      new StageLockfileResolutionError({
        detail: `Empty lockfile version for '${depName}'.`,
      }),
    );
  }
  const excludedPeers = excludedPeersForPackage(depName, optionalPeerExtensions);
  const { cleanRef, patchHash } = stripExcludedPeerTokens(rawRef, excludedPeers);
  return Effect.succeed({
    depName,
    packageName: depName,
    version: base,
    packageSpec: base,
    packageKey: `${depName}@${base}`,
    origRef: rawRef,
    origSnapshotKey: `${depName}@${rawRef}`,
    cleanRef,
    cleanSnapshotKey: `${depName}@${cleanRef}`,
    patchHash,
  });
}

function toTarget(ref: ParsedLockedPackageRef): LockedPackageTarget {
  return {
    depName: ref.depName,
    packageName: ref.packageName,
    version: ref.version,
    packageSpec: ref.packageSpec,
    packageKey: ref.packageKey,
    snapshotKey: ref.cleanSnapshotKey,
    patchHash: ref.patchHash,
  };
}

function targetsEqual(a: LockedPackageTarget, b: LockedPackageTarget): boolean {
  return (
    a.packageName === b.packageName &&
    a.version === b.version &&
    a.patchHash === b.patchHash &&
    a.snapshotKey === b.snapshotKey
  );
}

function formatTarget(target: Pick<LockedPackageTarget, "packageName" | "version" | "patchHash">) {
  return target.patchHash
    ? `${target.packageName}@${target.version}(patch_hash=${target.patchHash})`
    : `${target.packageName}@${target.version}`;
}

export interface ReadPnpmLockfileResult {
  readonly lockfile: PnpmLockfile;
  readonly leadingDocument: string | undefined;
}

/** pnpm 12 writes multi-document lockfiles (packageManager doc, then workspace doc); pick the workspace doc. */
export const readPnpmLockfile = Effect.fn("stage-lockfile.readPnpmLockfile")(function* (
  lockfilePath: string,
  requiredImporters: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(lockfilePath);
  const chunks = splitYamlDocuments(raw);
  if (chunks.length === 0) {
    return yield* new StageLockfileParseError({
      lockfilePath,
      detail: "lockfile is empty",
    });
  }

  let matchedIndex = -1;
  let matched: PnpmLockfile | undefined;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (chunk === undefined) continue;
    const doc = yield* decodeLockfileDocument(chunk).pipe(
      Effect.mapError(
        (error) => new StageLockfileParseError({ lockfilePath, detail: error.message }),
      ),
    );
    const importers = doc.importers ?? {};
    if (
      requiredImporters.every(
        (importer) =>
          Object.hasOwn(importers, importer) &&
          (importers[importer]?.dependencies !== undefined ||
            importers[importer]?.devDependencies !== undefined),
      )
    ) {
      matched = doc;
      matchedIndex = index;
    }
  }

  if (matched === undefined) {
    return yield* new StageLockfileParseError({
      lockfilePath,
      detail: `no lockfile document contained importers with dependencies for: ${requiredImporters.join(", ")}`,
    });
  }
  const leadingDocument = matchedIndex > 0 ? chunks[0] : undefined;
  return { lockfile: matched, leadingDocument } satisfies ReadPnpmLockfileResult;
});

/** Build a pruned pnpm-lock.yaml and exact verification plan for a staged `--frozen-lockfile` install. */
export const resolveStageLockfilePlan = Effect.fn("stage-lockfile.resolveStageLockfilePlan")(
  function* (input: {
    readonly lockfile: PnpmLockfile;
    readonly leadingDocument?: string;
    readonly sources: ReadonlyArray<StageLockfileSource>;
    readonly devSources?: ReadonlyArray<StageLockfileSource>;
    readonly extraDirectDependencies?: ReadonlyArray<string>;
    readonly workspaceOverrides?: Readonly<Record<string, string>>;
    readonly workspacePatchedDependencies?: Readonly<Record<string, string>>;
    readonly optionalPeerExtensions?: OptionalPeerExtensions;
  }): Effect.fn.Return<StageLockfilePlan, StageLockfileResolutionError> {
    const importers = input.lockfile.importers ?? {};
    const packages = input.lockfile.packages ?? {};
    const snapshots = input.lockfile.snapshots ?? {};
    const repoPatchedHashes = input.lockfile.patchedDependencies ?? {};
    const workspacePatchedPaths = input.workspacePatchedDependencies ?? {};

    const directDependencies: Record<string, string> = {};
    const devDependencies: Record<string, string> = {};
    const directTargets = new Map<string, LockedPackageTarget>();
    const rootImporterDeps: Record<string, { specifier: string; version: string }> = {};
    const rootImporterDevDeps: Record<string, { specifier: string; version: string }> = {};

    const prunedPackages: Record<string, Record<string, unknown>> = {};
    const prunedSnapshots: Record<string, Record<string, unknown>> = {};

    const versionsByPackage = new Map<string, Set<string>>();
    const refsByPackageName = new Map<string, Map<string, ParsedLockedPackageRef>>();
    const requiredEdgesBySnapshot = new Map<string, Map<string, LockedPackageTarget>>();
    const optionalEdgesBySnapshot = new Map<string, Map<string, LockedPackageTarget>>();
    const requiredEdgesByParentKey = new Map<string, Map<string, LockedPackageTarget>>();
    const optionalEdgesByParentKey = new Map<string, Map<string, LockedPackageTarget>>();
    const integrityByPackageKey = new Map<string, string>();
    const expectedPatchHashes = new Map<string, string>();
    const allPatchHashes = new Map<string, string>();

    interface WalkItem {
      readonly ref: ParsedLockedPackageRef;
      readonly isProd: boolean;
    }

    const queue: Array<WalkItem> = [];
    const visitedProd = new Set<string>();
    const visitedAll = new Set<string>();

    for (const source of input.sources) {
      const importerEntry = importers[source.importer];
      if (!importerEntry?.dependencies) {
        return yield* new StageLockfileResolutionError({
          detail: `Importer '${source.importer}' is missing dependencies in pnpm-lock.yaml.`,
        });
      }
      for (const depName of source.dependencyNames) {
        const depEntry = importerEntry.dependencies[depName];
        if (!depEntry) {
          return yield* new StageLockfileResolutionError({
            detail: `Direct dependency '${depName}' is missing from importer '${source.importer}' in pnpm-lock.yaml.`,
          });
        }
        const parsed = yield* parseLockedPackageRef(
          depName,
          depEntry.version,
          input.optionalPeerExtensions,
        );
        const target = toTarget(parsed);
        const existing = directTargets.get(depName);
        if (existing && !targetsEqual(existing, target)) {
          return yield* new StageLockfileResolutionError({
            detail: `Conflicting locked versions for direct dependency '${depName}': ${formatTarget(existing)} vs ${formatTarget(target)}.`,
          });
        }
        directDependencies[depName] = parsed.packageSpec;
        directTargets.set(depName, target);
        rootImporterDeps[depName] = {
          specifier: parsed.packageSpec,
          version: parsed.cleanRef,
        };
        queue.push({ ref: parsed, isProd: true });
      }
    }

    for (const source of input.devSources ?? []) {
      const importerEntry = importers[source.importer];
      if (!importerEntry) {
        return yield* new StageLockfileResolutionError({
          detail: `Dev importer '${source.importer}' is missing from pnpm-lock.yaml.`,
        });
      }
      for (const depName of source.dependencyNames) {
        const depEntry =
          importerEntry.dependencies?.[depName] ?? importerEntry.devDependencies?.[depName];
        if (!depEntry) {
          return yield* new StageLockfileResolutionError({
            detail: `Dev dependency '${depName}' is missing from importer '${source.importer}' in pnpm-lock.yaml.`,
          });
        }
        const parsed = yield* parseLockedPackageRef(
          depName,
          depEntry.version,
          input.optionalPeerExtensions,
        );
        devDependencies[depName] = parsed.packageSpec;
        rootImporterDevDeps[depName] = {
          specifier: parsed.packageSpec,
          version: parsed.cleanRef,
        };
        queue.push({ ref: parsed, isProd: false });
      }
    }

    const recordParentEdge = Effect.fnUntraced(function* (
      map: Map<string, Map<string, LockedPackageTarget>>,
      parentKey: string,
      depName: string,
      target: LockedPackageTarget,
    ) {
      let edges = map.get(parentKey);
      if (!edges) {
        edges = new Map();
        map.set(parentKey, edges);
      }
      const existing = edges.get(depName);
      if (existing && !targetsEqual(existing, target)) {
        return yield* new StageLockfileResolutionError({
          detail: `Conflicting locked edge '${parentKey}>${depName}': ${formatTarget(existing)} vs ${formatTarget(target)}.`,
        });
      }
      edges.set(depName, target);
    });

    while (queue.length > 0) {
      const item = queue.shift();
      if (item === undefined) continue;
      const { ref: current, isProd } = item;
      const alreadyVisitedAll = visitedAll.has(current.cleanSnapshotKey);
      const alreadyVisitedProd = visitedProd.has(current.cleanSnapshotKey);
      if (isProd ? alreadyVisitedProd : alreadyVisitedAll) continue;
      visitedAll.add(current.cleanSnapshotKey);
      if (isProd) visitedProd.add(current.cleanSnapshotKey);

      const snapshot = snapshots[current.origSnapshotKey];
      if (!snapshot) {
        return yield* new StageLockfileResolutionError({
          detail: `Snapshot '${current.origSnapshotKey}' is missing from pnpm-lock.yaml.`,
        });
      }
      const rawPkgEntry = packages[current.packageKey];
      if (!rawPkgEntry) {
        return yield* new StageLockfileResolutionError({
          detail: `Package entry '${current.packageKey}' is missing from pnpm-lock.yaml.`,
        });
      }
      const pkgMeta = Option.getOrUndefined(decodePackageEntryMeta(rawPkgEntry));
      prunedPackages[current.packageKey] = rawPkgEntry;

      if (current.patchHash !== undefined) {
        const expectedRepoHash = repoPatchedHashes[current.packageKey];
        if (expectedRepoHash !== undefined && expectedRepoHash !== current.patchHash) {
          return yield* new StageLockfileResolutionError({
            detail: `Patch hash mismatch for '${current.packageKey}': snapshot has ${current.patchHash}, lockfile patchedDependencies has ${expectedRepoHash}.`,
          });
        }
        allPatchHashes.set(current.packageKey, current.patchHash);
        if (isProd) {
          expectedPatchHashes.set(current.packageKey, current.patchHash);
        }
      }

      if (isProd) {
        let versions = versionsByPackage.get(current.packageName);
        if (!versions) {
          versions = new Set<string>();
          versionsByPackage.set(current.packageName, versions);
        }
        versions.add(current.version);

        let refs = refsByPackageName.get(current.packageName);
        if (!refs) {
          refs = new Map<string, ParsedLockedPackageRef>();
          refsByPackageName.set(current.packageName, refs);
        }
        refs.set(current.cleanSnapshotKey, current);

        const integrity = pkgMeta?.resolution?.integrity;
        if (integrity) {
          integrityByPackageKey.set(current.packageKey, integrity);
        }
      }

      const peerDeps = pkgMeta?.peerDependencies ?? {};
      const excludedPeers = excludedPeersForPackage(
        current.packageName,
        input.optionalPeerExtensions,
      );

      const prunedSnap: Record<string, unknown> = {};
      if (snapshot.optional === true) {
        prunedSnap.optional = true;
      }
      if (snapshot.transitivePeerDependencies) {
        const keptTransitivePeers = snapshot.transitivePeerDependencies.filter(
          (peer) => !excludedPeers.has(peer),
        );
        if (keptTransitivePeers.length > 0) {
          prunedSnap.transitivePeerDependencies = keptTransitivePeers;
        }
      }

      const snapRequiredEdges = new Map<string, LockedPackageTarget>();
      const snapOptionalEdges = new Map<string, LockedPackageTarget>();

      for (const field of ["dependencies", "optionalDependencies"] as const) {
        const rawEdges = snapshot[field];
        if (!rawEdges) continue;
        const mappedEdges: Record<string, string> = {};
        for (const [childDepName, childRawRef] of Object.entries(rawEdges)) {
          if (Object.hasOwn(peerDeps, childDepName) && excludedPeers.has(childDepName)) {
            continue;
          }
          const child = yield* parseLockedPackageRef(
            childDepName,
            childRawRef,
            input.optionalPeerExtensions,
          );
          mappedEdges[childDepName] = child.cleanRef;
          if (isProd) {
            const childTarget = toTarget(child);
            if (field === "dependencies") {
              snapRequiredEdges.set(childDepName, childTarget);
              yield* recordParentEdge(
                requiredEdgesByParentKey,
                current.packageKey,
                childDepName,
                childTarget,
              );
            } else {
              snapOptionalEdges.set(childDepName, childTarget);
              yield* recordParentEdge(
                optionalEdgesByParentKey,
                current.packageKey,
                childDepName,
                childTarget,
              );
            }
          }
          queue.push({ ref: child, isProd });
        }
        if (Object.keys(mappedEdges).length > 0) {
          prunedSnap[field] = mappedEdges;
        }
      }

      if (isProd) {
        requiredEdgesBySnapshot.set(current.cleanSnapshotKey, snapRequiredEdges);
        optionalEdgesBySnapshot.set(current.cleanSnapshotKey, snapOptionalEdges);
      }
      if (!alreadyVisitedAll) {
        prunedSnapshots[current.cleanSnapshotKey] = prunedSnap;
      }
    }

    for (const extraName of input.extraDirectDependencies ?? []) {
      const refs = refsByPackageName.get(extraName);
      if (!refs || refs.size === 0) {
        return yield* new StageLockfileResolutionError({
          detail: `Extra staged dependency '${extraName}' was not found in the pnpm-lock.yaml closure.`,
        });
      }
      if (refs.size > 1) {
        return yield* new StageLockfileResolutionError({
          detail: `Extra staged dependency '${extraName}' matched multiple lockfile snapshots: ${[...refs.keys()].sort().join(", ")}.`,
        });
      }
      const [extraRef] = refs.values();
      if (extraRef === undefined) continue;
      const target = toTarget(extraRef);
      directDependencies[extraName] = extraRef.packageSpec;
      directTargets.set(extraName, target);
      rootImporterDeps[extraName] = {
        specifier: extraRef.packageSpec,
        version: extraRef.cleanRef,
      };
      // Direct dependencies are non-optional even if only reachable via optionalDependencies in the repo lockfile.
      const existingSnap = prunedSnapshots[extraRef.cleanSnapshotKey];
      if (existingSnap && "optional" in existingSnap) {
        delete existingSnap.optional;
      }
    }

    const stagePatchedDependencies: Record<string, string> = {};
    const prunedLockPatchedDependencies: Record<string, string> = {};
    for (const [pkgKey, hash] of [...allPatchHashes.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const patchPath = workspacePatchedPaths[pkgKey];
      if (!patchPath) {
        return yield* new StageLockfileResolutionError({
          detail: `Locked package '${pkgKey}' has patch_hash=${hash} in pnpm-lock.yaml but is missing from pnpm-workspace.yaml patchedDependencies.`,
        });
      }
      stagePatchedDependencies[pkgKey] = patchPath;
      prunedLockPatchedDependencies[pkgKey] = hash;
    }

    const stageOverrides: Record<string, string> = { ...input.workspaceOverrides };

    const prunedLockfileDoc: Record<string, unknown> = {
      lockfileVersion: input.lockfile.lockfileVersion,
      ...(input.lockfile.settings ? { settings: input.lockfile.settings } : {}),
      ...(Object.keys(stageOverrides).length > 0 ? { overrides: stageOverrides } : {}),
      ...(Object.keys(prunedLockPatchedDependencies).length > 0
        ? { patchedDependencies: prunedLockPatchedDependencies }
        : {}),
      importers: {
        ".": {
          dependencies: rootImporterDeps,
          ...(Object.keys(rootImporterDevDeps).length > 0
            ? { devDependencies: rootImporterDevDeps }
            : {}),
        },
      },
      packages: prunedPackages,
      snapshots: prunedSnapshots,
    };

    const prunedYaml = yield* encodeYamlUnknown(prunedLockfileDoc).pipe(
      Effect.mapError(
        (error) =>
          new StageLockfileResolutionError({
            detail: `Failed to serialize pruned pnpm-lock.yaml: ${error.message}`,
          }),
      ),
    );
    const lockfileYaml =
      input.leadingDocument !== undefined
        ? `---\n${input.leadingDocument}\n\n---\n${prunedYaml}`
        : prunedYaml;

    return {
      directDependencies,
      devDependencies,
      directTargets,
      stageOverrides,
      stagePatchedDependencies,
      expectedPatchHashes,
      versionsByPackage,
      requiredEdgesBySnapshot,
      optionalEdgesBySnapshot,
      requiredEdgesByParentKey,
      optionalEdgesByParentKey,
      integrityByPackageKey,
      lockfileYaml,
    };
  },
);

export const loadStageLockfilePlan = Effect.fn("stage-lockfile.loadStageLockfilePlan")(
  function* (input: {
    readonly repoRoot: string;
    readonly sources: ReadonlyArray<StageLockfileSource>;
    readonly devSources?: ReadonlyArray<StageLockfileSource>;
    readonly extraDirectDependencies?: ReadonlyArray<string>;
    readonly workspaceOverrides?: Readonly<Record<string, string>>;
    readonly workspacePatchedDependencies?: Readonly<Record<string, string>>;
    readonly optionalPeerExtensions?: OptionalPeerExtensions;
  }) {
    const path = yield* Path.Path;
    const lockfilePath = path.join(input.repoRoot, "pnpm-lock.yaml");
    const requiredImporters = [
      ...new Set([
        ...input.sources.map((source) => source.importer),
        ...(input.devSources ?? []).map((source) => source.importer),
      ]),
    ];
    const { lockfile, leadingDocument } = yield* readPnpmLockfile(lockfilePath, requiredImporters);
    return yield* resolveStageLockfilePlan({
      lockfile,
      ...(leadingDocument !== undefined ? { leadingDocument } : {}),
      sources: input.sources,
      ...(input.devSources ? { devSources: input.devSources } : {}),
      ...(input.extraDirectDependencies
        ? { extraDirectDependencies: input.extraDirectDependencies }
        : {}),
      ...(input.workspaceOverrides ? { workspaceOverrides: input.workspaceOverrides } : {}),
      ...(input.workspacePatchedDependencies
        ? { workspacePatchedDependencies: input.workspacePatchedDependencies }
        : {}),
      ...(input.optionalPeerExtensions
        ? { optionalPeerExtensions: input.optionalPeerExtensions }
        : {}),
    });
  },
);

interface InstalledPackageRecord {
  readonly name: string;
  readonly version: string;
  readonly displayPath: string;
  readonly realDir: string;
  readonly pnpmStoreEntry: string | undefined;
}

const collectInstalledPackages = Effect.fn("stage-lockfile.collectInstalledPackages")(function* (
  stageDir: string,
  nodeModulesRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const visitedRealDirs = new Set<string>();
  const packages: Array<InstalledPackageRecord> = [];
  const errors: Array<string> = [];

  const pnpmStoreRoot = path.join(nodeModulesRoot, ".pnpm");

  const extractPnpmStoreEntry = (realDir: string): string | undefined => {
    const rel = path.relative(pnpmStoreRoot, realDir);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    return rel.split(path.sep)[0];
  };

  const inspectPackageDir = Effect.fnUntraced(function* (
    pkgDir: string,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const resolved = yield* fs.realPath(pkgDir).pipe(Effect.option);
    if (Option.isNone(resolved)) {
      errors.push(`Unresolvable package path: ${path.relative(stageDir, pkgDir)}`);
      return;
    }
    const realDir = resolved.value;
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);

    const manifestPath = path.join(realDir, "package.json");
    if (!(yield* fs.exists(manifestPath))) return;
    const raw = yield* fs.readFileString(manifestPath);
    const decoded = yield* decodeInstalledPackageManifest(raw).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      errors.push(`Invalid package.json at ${path.relative(stageDir, manifestPath)}`);
      return;
    }
    packages.push({
      name: decoded.value.name,
      version: decoded.value.version,
      displayPath: path.relative(stageDir, pkgDir),
      realDir,
      pnpmStoreEntry: extractPnpmStoreEntry(realDir),
    });

    const nestedNodeModules = path.join(realDir, "node_modules");
    if (yield* fs.exists(nestedNodeModules)) {
      yield* scanNodeModulesDir(nestedNodeModules, false);
    }
  });

  const scanNodeModulesDir = Effect.fnUntraced(function* (
    dir: string,
    includePnpmStore: boolean,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    for (const entry of entries) {
      const entryPath = path.join(dir, entry);
      if (entry === ".pnpm") {
        if (!includePnpmStore) continue;
        const storeEntries = yield* fs
          .readDirectory(entryPath)
          .pipe(Effect.orElseSucceed(() => []));
        for (const storeEntry of storeEntries) {
          if (storeEntry === "node_modules") continue;
          const storePkgNodeModules = path.join(entryPath, storeEntry, "node_modules");
          const stat = yield* fs.stat(storePkgNodeModules).pipe(Effect.option);
          if (Option.isSome(stat) && stat.value.type === "Directory") {
            yield* scanNodeModulesDir(storePkgNodeModules, false);
          }
        }
        continue;
      }
      if (entry.startsWith(".")) continue;
      if (entry.startsWith("@")) {
        const scopedEntries = yield* fs
          .readDirectory(entryPath)
          .pipe(Effect.orElseSucceed(() => []));
        for (const scopedEntry of scopedEntries) {
          yield* inspectPackageDir(path.join(entryPath, scopedEntry));
        }
        continue;
      }
      yield* inspectPackageDir(entryPath);
    }
  });

  yield* scanNodeModulesDir(nodeModulesRoot, true);
  return { packages, errors };
});

/** Resolve `depName` from `parentRealDir` using Node's node_modules walk bounded at `stageDir`. */
const resolveInstalledChildManifest = Effect.fnUntraced(function* (
  stageDir: string,
  parentRealDir: string,
  depName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedStageDir = yield* fs.realPath(stageDir).pipe(Effect.orElseSucceed(() => stageDir));
  const depSegments = depName.split("/");
  let current = parentRealDir;
  for (;;) {
    const candidate = path.join(current, "node_modules", ...depSegments, "package.json");
    if (yield* fs.exists(candidate)) {
      const raw = yield* fs.readFileString(candidate);
      const decoded = yield* decodeInstalledPackageManifest(raw).pipe(Effect.option);
      return Option.isSome(decoded)
        ? ({ status: "found", manifest: decoded.value, path: candidate } as const)
        : ({ status: "invalid", path: candidate } as const);
    }
    if (current === resolvedStageDir) break;
    const next = path.dirname(current);
    if (next === current) break;
    const rel = path.relative(resolvedStageDir, next);
    if (rel.startsWith("..") || path.isAbsolute(rel)) break;
    current = next;
  }
  return { status: "missing" } as const;
});

const verifyLockfileGraph = Effect.fn("stage-lockfile.verifyLockfileGraph")(function* (
  lockfilePath: string,
  label: string,
  plan: StageLockfilePlan,
) {
  const { lockfile: stagedLock } = yield* readPnpmLockfile(lockfilePath, ["."]);
  const mismatches: Array<string> = [];
  const rootDeps = stagedLock.importers?.["."]?.dependencies ?? {};
  const stagedSnapshots = stagedLock.snapshots ?? {};
  const stagedPackages = stagedLock.packages ?? {};
  const stagedPatched = stagedLock.patchedDependencies ?? {};
  const queue: Array<ParsedLockedPackageRef> = [];
  const visited = new Set<string>();

  for (const [pkgKey, expectedHash] of plan.expectedPatchHashes) {
    const actualHash = stagedPatched[pkgKey];
    if (actualHash !== expectedHash) {
      mismatches.push(
        `${label} patchedDependencies mismatch for '${pkgKey}': staged ${actualHash ?? "<missing>"}, expected ${expectedHash}`,
      );
    }
  }

  for (const [depName, target] of plan.directTargets) {
    const stagedDep = rootDeps[depName];
    if (!stagedDep) {
      mismatches.push(`${label} is missing direct dependency '${depName}'`);
      continue;
    }
    const parsed = yield* parseLockedPackageRef(depName, stagedDep.version).pipe(Effect.option);
    if (Option.isNone(parsed)) {
      mismatches.push(`${label} resolved '${depName}' to unsupported ref '${stagedDep.version}'`);
      continue;
    }
    const actual = toTarget(parsed.value);
    if (!targetsEqual(actual, target)) {
      mismatches.push(
        `${label} resolved '${depName}' to ${formatTarget(actual)}, expected ${formatTarget(target)}`,
      );
      continue;
    }
    queue.push(parsed.value);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || visited.has(current.cleanSnapshotKey)) continue;
    visited.add(current.cleanSnapshotKey);

    const expectedIntegrity = plan.integrityByPackageKey.get(current.packageKey);
    const rawStagedPkg = stagedPackages[current.packageKey];
    const stagedIntegrity = rawStagedPkg
      ? Option.getOrUndefined(decodePackageEntryMeta(rawStagedPkg))?.resolution?.integrity
      : undefined;
    if (expectedIntegrity !== undefined && stagedIntegrity !== expectedIntegrity) {
      mismatches.push(
        `${label} integrity mismatch for ${current.packageKey}: staged ${stagedIntegrity ?? "<missing>"}, expected ${expectedIntegrity}`,
      );
    }

    const snapshot = stagedSnapshots[current.cleanSnapshotKey];
    if (!snapshot) {
      mismatches.push(`${label} is missing snapshot '${current.cleanSnapshotKey}'`);
      continue;
    }

    const expectedRequired =
      plan.requiredEdgesBySnapshot.get(current.cleanSnapshotKey) ?? new Map();
    const expectedOptional =
      plan.optionalEdgesBySnapshot.get(current.cleanSnapshotKey) ?? new Map();

    for (const [reqDepName, expectedTarget] of expectedRequired) {
      if (!snapshot.dependencies || !Object.hasOwn(snapshot.dependencies, reqDepName)) {
        mismatches.push(
          `${label} snapshot '${current.cleanSnapshotKey}' is missing required dependency '${reqDepName}' (expected ${formatTarget(expectedTarget)})`,
        );
      }
    }

    for (const field of ["dependencies", "optionalDependencies"] as const) {
      for (const [childDepName, childRawRef] of Object.entries(snapshot[field] ?? {})) {
        const child = yield* parseLockedPackageRef(childDepName, childRawRef).pipe(Effect.option);
        if (Option.isNone(child)) {
          mismatches.push(
            `${label} edge '${current.cleanSnapshotKey}>${childDepName}' has unsupported ref '${childRawRef}'`,
          );
          continue;
        }
        const actualTarget = toTarget(child.value);
        const expectedTarget =
          field === "dependencies"
            ? expectedRequired.get(childDepName)
            : expectedOptional.get(childDepName);
        if (expectedTarget === undefined) {
          mismatches.push(
            `unexpected transitive ${field} edge '${current.cleanSnapshotKey}>${childDepName}' -> ${formatTarget(actualTarget)} in ${label}`,
          );
        } else if (!targetsEqual(actualTarget, expectedTarget)) {
          mismatches.push(
            `transitive drift on '${current.cleanSnapshotKey}>${childDepName}' in ${label}: staged ${formatTarget(actualTarget)}, expected ${formatTarget(expectedTarget)}`,
          );
        } else {
          queue.push(child.value);
        }
      }
    }
  }

  return mismatches;
});

/** Fail closed if any staged package on disk, parent resolution edge, patch hash, or lockfile entry drifts from pnpm-lock.yaml. */
export const verifyStagedNodeModulesAgainstLockfile = Effect.fn(
  "stage-lockfile.verifyStagedNodeModulesAgainstLockfile",
)(function* (input: { readonly stageDir: string; readonly plan: StageLockfilePlan }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nodeModulesRoot = path.join(input.stageDir, "node_modules");
  const mismatches: Array<string> = [];

  if (!(yield* fs.exists(nodeModulesRoot))) {
    return yield* new StageLockfileMismatchError({
      stageDir: input.stageDir,
      mismatches: ["node_modules directory was not created by the staged install"],
    });
  }

  for (const [depName, target] of input.plan.directTargets) {
    const manifestPath = path.join(nodeModulesRoot, ...depName.split("/"), "package.json");
    if (!(yield* fs.exists(manifestPath))) {
      mismatches.push(`missing direct dependency '${depName}' (expected ${formatTarget(target)})`);
      continue;
    }
    const raw = yield* fs.readFileString(manifestPath);
    const decoded = yield* decodeInstalledPackageManifest(raw).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      mismatches.push(`invalid package.json for direct dependency '${depName}'`);
      continue;
    }
    if (decoded.value.name !== target.packageName || decoded.value.version !== target.version) {
      mismatches.push(
        `direct dependency '${depName}' installed ${decoded.value.name}@${decoded.value.version}, expected ${target.packageName}@${target.version}`,
      );
    }
  }

  const { packages, errors } = yield* collectInstalledPackages(input.stageDir, nodeModulesRoot);
  mismatches.push(...errors);

  for (const pkg of packages) {
    const allowedVersions = input.plan.versionsByPackage.get(pkg.name);
    if (!allowedVersions) {
      mismatches.push(
        `unexpected package ${pkg.name}@${pkg.version} at ${pkg.displayPath} (not in repo pnpm-lock.yaml closure)`,
      );
      continue;
    }
    if (!allowedVersions.has(pkg.version)) {
      mismatches.push(
        `version drift for ${pkg.name} at ${pkg.displayPath}: installed ${pkg.version}, expected ${[...allowedVersions].sort().join(" or ")}`,
      );
      continue;
    }

    const pkgKey = `${pkg.name}@${pkg.version}`;
    const expectedPatchHash = input.plan.expectedPatchHashes.get(pkgKey);
    if (expectedPatchHash !== undefined && pkg.pnpmStoreEntry !== undefined) {
      const flattenedUnpatched = `${pkg.name.replace("/", "+")}@${pkg.version}`;
      const patchMatch = /_patch_hash=([a-f0-9]+)/.exec(pkg.pnpmStoreEntry);
      if (
        pkg.pnpmStoreEntry === flattenedUnpatched ||
        (patchMatch !== null && patchMatch[1] !== expectedPatchHash)
      ) {
        mismatches.push(
          `unpatched or wrong-patch package ${pkgKey} in .pnpm store entry '${pkg.pnpmStoreEntry}' (expected patch_hash=${expectedPatchHash})`,
        );
      }
    }

    const requiredEdges = input.plan.requiredEdgesByParentKey.get(pkgKey) ?? new Map();
    for (const [childDepName, expectedTarget] of requiredEdges) {
      const resolved = yield* resolveInstalledChildManifest(
        input.stageDir,
        pkg.realDir,
        childDepName,
      );
      if (resolved.status === "missing") {
        mismatches.push(
          `${pkgKey} at ${pkg.displayPath} is missing required dependency '${childDepName}' (expected ${formatTarget(expectedTarget)})`,
        );
      } else if (resolved.status === "invalid") {
        mismatches.push(
          `${pkgKey} at ${pkg.displayPath} resolved '${childDepName}' to invalid package.json at ${path.relative(input.stageDir, resolved.path)}`,
        );
      } else if (
        resolved.manifest.name !== expectedTarget.packageName ||
        resolved.manifest.version !== expectedTarget.version
      ) {
        mismatches.push(
          `${pkgKey} at ${pkg.displayPath} resolved '${childDepName}' to ${resolved.manifest.name}@${resolved.manifest.version}, expected ${expectedTarget.packageName}@${expectedTarget.version}`,
        );
      }
    }

    const optionalEdges = input.plan.optionalEdgesByParentKey.get(pkgKey) ?? new Map();
    for (const [childDepName, expectedTarget] of optionalEdges) {
      const resolved = yield* resolveInstalledChildManifest(
        input.stageDir,
        pkg.realDir,
        childDepName,
      );
      if (resolved.status === "invalid") {
        mismatches.push(
          `${pkgKey} at ${pkg.displayPath} resolved optional dependency '${childDepName}' to invalid package.json at ${path.relative(input.stageDir, resolved.path)}`,
        );
      } else if (
        resolved.status === "found" &&
        (resolved.manifest.name !== expectedTarget.packageName ||
          resolved.manifest.version !== expectedTarget.version)
      ) {
        mismatches.push(
          `${pkgKey} at ${pkg.displayPath} resolved optional dependency '${childDepName}' to ${resolved.manifest.name}@${resolved.manifest.version}, expected ${expectedTarget.packageName}@${expectedTarget.version}`,
        );
      }
    }
  }

  // Verify hoisted patch hashes via pnpm's .modules.yaml when present.
  const modulesYamlPath = path.join(nodeModulesRoot, ".modules.yaml");
  if (input.plan.expectedPatchHashes.size > 0 && (yield* fs.exists(modulesYamlPath))) {
    const rawModules = yield* fs.readFileString(modulesYamlPath);
    const modules = Option.getOrUndefined(decodeModulesYaml(rawModules));
    const hoistedLocations = modules?.hoistedLocations;
    if (hoistedLocations) {
      for (const [pkgKey, expectedHash] of input.plan.expectedPatchHashes) {
        const expectedToken = `patch_hash=${expectedHash}`;
        const matchingKeys = Object.keys(hoistedLocations).filter(
          (key) => key === pkgKey || key.startsWith(`${pkgKey}(`),
        );
        if (matchingKeys.length > 0 && !matchingKeys.every((key) => key.includes(expectedToken))) {
          mismatches.push(
            `hoisted .modules.yaml recorded '${pkgKey}' without ${expectedToken}: ${matchingKeys.join(", ")}`,
          );
        }
      }
    }
  }

  const stagedLockfilePath = path.join(input.stageDir, "pnpm-lock.yaml");
  if (!(yield* fs.exists(stagedLockfilePath))) {
    mismatches.push("staged pnpm-lock.yaml is missing");
  } else {
    const lockMismatches = yield* verifyLockfileGraph(
      stagedLockfilePath,
      "staged pnpm-lock.yaml",
      input.plan,
    );
    mismatches.push(...lockMismatches);
  }

  const virtualStoreLockfilePath = path.join(nodeModulesRoot, ".pnpm/lock.yaml");
  if (yield* fs.exists(virtualStoreLockfilePath)) {
    const storeLockMismatches = yield* verifyLockfileGraph(
      virtualStoreLockfilePath,
      "node_modules/.pnpm/lock.yaml",
      input.plan,
    );
    mismatches.push(...storeLockMismatches);
  }

  if (mismatches.length > 0) {
    return yield* new StageLockfileMismatchError({
      stageDir: input.stageDir,
      mismatches: [...new Set(mismatches)].sort(),
    });
  }
});
