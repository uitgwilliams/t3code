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
});

const LockfilePackageEntry = Schema.Struct({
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
});

const PnpmLockfile = Schema.Struct({
  lockfileVersion: Schema.Union([Schema.String, Schema.Number]),
  importers: Schema.optional(Schema.Record(Schema.String, LockfileImporter)),
  packages: Schema.optional(Schema.Record(Schema.String, LockfilePackageEntry)),
  snapshots: Schema.optional(Schema.Record(Schema.String, LockfileSnapshot)),
});
export type PnpmLockfile = typeof PnpmLockfile.Type;

const InstalledPackageManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
});

const decodeLockfileDocument = Schema.decodeEffect(fromYaml(PnpmLockfile));
const decodeInstalledPackageManifest = Schema.decodeEffect(
  Schema.fromJsonString(InstalledPackageManifest),
);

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

export interface LockedDirectTarget {
  readonly packageName: string;
  readonly version: string;
  readonly packageSpec: string;
}

export interface StageLockfilePlan {
  readonly directDependencies: Record<string, string>;
  readonly directTargets: ReadonlyMap<string, LockedDirectTarget>;
  readonly overrides: Record<string, string>;
  readonly versionsByPackage: ReadonlyMap<string, ReadonlySet<string>>;
  readonly edgeVersions: ReadonlyMap<string, string>;
  readonly integrityByPackageKey: ReadonlyMap<string, string>;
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
  readonly snapshotKey: string;
}

function splitYamlDocuments(source: string): ReadonlyArray<string> {
  return source
    .split(/^---[ \t]*\r?$/m)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0 && chunk !== "...");
}

function getOverrideTargetPackageName(selector: string): string {
  const leaf = selector.split(">").at(-1)?.trim() ?? selector.trim();
  const versionAt = leaf.indexOf("@", 1);
  return versionAt > 0 ? leaf.slice(0, versionAt) : leaf;
}

function parseLockedPackageRef(
  depName: string,
  rawRef: string,
): Effect.Effect<ParsedLockedPackageRef, StageLockfileResolutionError> {
  const parenIndex = rawRef.indexOf("(");
  const base = parenIndex === -1 ? rawRef : rawRef.slice(0, parenIndex);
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
    return Effect.succeed({
      depName,
      packageName,
      version,
      packageSpec: `npm:${packageName}@${version}`,
      packageKey: `${packageName}@${version}`,
      snapshotKey: rawRef,
    });
  }
  if (!base) {
    return Effect.fail(
      new StageLockfileResolutionError({
        detail: `Empty lockfile version for '${depName}'.`,
      }),
    );
  }
  return Effect.succeed({
    depName,
    packageName: depName,
    version: base,
    packageSpec: base,
    packageKey: `${depName}@${base}`,
    snapshotKey: `${depName}@${rawRef}`,
  });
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

  let matched: PnpmLockfile | undefined;
  for (const chunk of chunks) {
    const doc = yield* decodeLockfileDocument(chunk).pipe(
      Effect.mapError(
        (error) => new StageLockfileParseError({ lockfilePath, detail: error.message }),
      ),
    );
    const importers = doc.importers ?? {};
    if (
      requiredImporters.every(
        (importer) =>
          Object.hasOwn(importers, importer) && importers[importer]?.dependencies !== undefined,
      )
    ) {
      matched = doc;
    }
  }

  if (matched === undefined) {
    return yield* new StageLockfileParseError({
      lockfilePath,
      detail: `no lockfile document contained importers with dependencies for: ${requiredImporters.join(", ")}`,
    });
  }
  return matched;
});

/** Derive exact direct pins and parent-scoped transitive overrides from the repo's pnpm-lock.yaml. */
export const resolveStageLockfilePlan = Effect.fn("stage-lockfile.resolveStageLockfilePlan")(
  function* (input: {
    readonly lockfile: PnpmLockfile;
    readonly sources: ReadonlyArray<StageLockfileSource>;
    readonly extraDirectDependencies?: ReadonlyArray<string>;
    readonly workspaceOverrides?: Readonly<Record<string, string>>;
    readonly optionalPeerExtensions?: OptionalPeerExtensions;
  }): Effect.fn.Return<StageLockfilePlan, StageLockfileResolutionError> {
    const importers = input.lockfile.importers ?? {};
    const packages = input.lockfile.packages ?? {};
    const snapshots = input.lockfile.snapshots ?? {};

    const directDependencies: Record<string, string> = {};
    const directTargets = new Map<string, LockedDirectTarget>();
    const versionsByPackage = new Map<string, Set<string>>();
    const closureTargetNames = new Set<string>();
    const edgeSpecs = new Map<string, string>();
    const edgeVersions = new Map<string, string>();
    const integrityByPackageKey = new Map<string, string>();
    const queue: Array<ParsedLockedPackageRef> = [];
    const visitedSnapshots = new Set<string>();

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
        const parsed = yield* parseLockedPackageRef(depName, depEntry.version);
        const existing = directTargets.get(depName);
        if (existing && existing.packageSpec !== parsed.packageSpec) {
          return yield* new StageLockfileResolutionError({
            detail: `Conflicting locked versions for direct dependency '${depName}': ${existing.packageSpec} vs ${parsed.packageSpec}.`,
          });
        }
        directDependencies[depName] = parsed.packageSpec;
        directTargets.set(depName, {
          packageName: parsed.packageName,
          version: parsed.version,
          packageSpec: parsed.packageSpec,
        });
        closureTargetNames.add(depName);
        closureTargetNames.add(parsed.packageName);
        queue.push(parsed);
      }
    }

    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined || visitedSnapshots.has(current.snapshotKey)) continue;
      visitedSnapshots.add(current.snapshotKey);

      const snapshot = snapshots[current.snapshotKey];
      if (!snapshot) {
        return yield* new StageLockfileResolutionError({
          detail: `Snapshot '${current.snapshotKey}' is missing from pnpm-lock.yaml.`,
        });
      }
      const pkgMeta = packages[current.packageKey];
      if (!pkgMeta) {
        return yield* new StageLockfileResolutionError({
          detail: `Package entry '${current.packageKey}' is missing from pnpm-lock.yaml.`,
        });
      }
      let versions = versionsByPackage.get(current.packageName);
      if (!versions) {
        versions = new Set<string>();
        versionsByPackage.set(current.packageName, versions);
      }
      versions.add(current.version);
      if (pkgMeta.resolution?.integrity) {
        integrityByPackageKey.set(current.packageKey, pkgMeta.resolution.integrity);
      }

      const peerDeps = pkgMeta.peerDependencies ?? {};
      const peerMeta = input.optionalPeerExtensions?.[current.packageName]?.peerDependenciesMeta;
      for (const field of ["dependencies", "optionalDependencies"] as const) {
        for (const [childDepName, childRawRef] of Object.entries(snapshot[field] ?? {})) {
          if (
            Object.hasOwn(peerDeps, childDepName) &&
            peerMeta?.[childDepName]?.optional === true
          ) {
            continue;
          }
          const child = yield* parseLockedPackageRef(childDepName, childRawRef);
          const edgeKey = `${current.packageName}@${current.version}>${childDepName}`;
          const existingEdgeSpec = edgeSpecs.get(edgeKey);
          if (existingEdgeSpec !== undefined && existingEdgeSpec !== child.packageSpec) {
            return yield* new StageLockfileResolutionError({
              detail: `Conflicting locked transitive edge '${edgeKey}': ${existingEdgeSpec} vs ${child.packageSpec}.`,
            });
          }
          edgeSpecs.set(edgeKey, child.packageSpec);
          edgeVersions.set(edgeKey, `${child.packageName}@${child.version}`);
          closureTargetNames.add(childDepName);
          closureTargetNames.add(child.packageName);
          queue.push(child);
        }
      }
    }

    for (const extraName of input.extraDirectDependencies ?? []) {
      const lockedVersions = versionsByPackage.get(extraName);
      if (!lockedVersions || lockedVersions.size === 0) {
        return yield* new StageLockfileResolutionError({
          detail: `Extra staged dependency '${extraName}' was not found in the pnpm-lock.yaml closure.`,
        });
      }
      if (lockedVersions.size > 1) {
        return yield* new StageLockfileResolutionError({
          detail: `Extra staged dependency '${extraName}' matched multiple lockfile versions: ${[...lockedVersions].sort().join(", ")}.`,
        });
      }
      const [version] = lockedVersions;
      if (version === undefined) continue;
      directDependencies[extraName] = version;
      directTargets.set(extraName, {
        packageName: extraName,
        version,
        packageSpec: version,
      });
      closureTargetNames.add(extraName);
    }

    const overrides: Record<string, string> = {};
    for (const [selector, spec] of Object.entries(input.workspaceOverrides ?? {})) {
      if (spec === "-" || !closureTargetNames.has(getOverrideTargetPackageName(selector))) {
        overrides[selector] = spec;
      }
    }
    for (const [edgeKey, edgeSpec] of [...edgeSpecs.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      overrides[edgeKey] = edgeSpec;
    }

    return {
      directDependencies,
      directTargets,
      overrides,
      versionsByPackage,
      edgeVersions,
      integrityByPackageKey,
    };
  },
);

export const loadStageLockfilePlan = Effect.fn("stage-lockfile.loadStageLockfilePlan")(
  function* (input: {
    readonly repoRoot: string;
    readonly sources: ReadonlyArray<StageLockfileSource>;
    readonly extraDirectDependencies?: ReadonlyArray<string>;
    readonly workspaceOverrides?: Readonly<Record<string, string>>;
    readonly optionalPeerExtensions?: OptionalPeerExtensions;
  }) {
    const path = yield* Path.Path;
    const lockfilePath = path.join(input.repoRoot, "pnpm-lock.yaml");
    const lockfile = yield* readPnpmLockfile(
      lockfilePath,
      input.sources.map((source) => source.importer),
    );
    return yield* resolveStageLockfilePlan({
      lockfile,
      sources: input.sources,
      ...(input.extraDirectDependencies
        ? { extraDirectDependencies: input.extraDirectDependencies }
        : {}),
      ...(input.workspaceOverrides ? { workspaceOverrides: input.workspaceOverrides } : {}),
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

const verifyStagedLockfileGraph = Effect.fn("stage-lockfile.verifyStagedLockfileGraph")(function* (
  stagedLockfilePath: string,
  plan: StageLockfilePlan,
) {
  const stagedLock = yield* readPnpmLockfile(stagedLockfilePath, ["."]);
  const mismatches: Array<string> = [];
  const rootDeps = stagedLock.importers?.["."]?.dependencies ?? {};
  const stagedSnapshots = stagedLock.snapshots ?? {};
  const stagedPackages = stagedLock.packages ?? {};
  const queue: Array<ParsedLockedPackageRef> = [];
  const visited = new Set<string>();

  for (const [depName, target] of plan.directTargets) {
    const stagedDep = rootDeps[depName];
    if (!stagedDep) {
      mismatches.push(`staged pnpm-lock.yaml is missing direct dependency '${depName}'`);
      continue;
    }
    const parsed = yield* parseLockedPackageRef(depName, stagedDep.version).pipe(Effect.option);
    if (Option.isNone(parsed)) {
      mismatches.push(
        `staged pnpm-lock.yaml resolved '${depName}' to unsupported ref '${stagedDep.version}'`,
      );
      continue;
    }
    if (
      parsed.value.packageName !== target.packageName ||
      parsed.value.version !== target.version
    ) {
      mismatches.push(
        `staged pnpm-lock.yaml resolved '${depName}' to ${parsed.value.packageName}@${parsed.value.version}, expected ${target.packageName}@${target.version}`,
      );
      continue;
    }
    queue.push(parsed.value);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || visited.has(current.snapshotKey)) continue;
    visited.add(current.snapshotKey);

    const expectedIntegrity = plan.integrityByPackageKey.get(current.packageKey);
    const stagedIntegrity = stagedPackages[current.packageKey]?.resolution?.integrity;
    if (expectedIntegrity && stagedIntegrity && expectedIntegrity !== stagedIntegrity) {
      mismatches.push(
        `integrity mismatch for ${current.packageKey}: staged ${stagedIntegrity}, expected ${expectedIntegrity}`,
      );
    }

    const snapshot = stagedSnapshots[current.snapshotKey];
    if (!snapshot) {
      mismatches.push(`staged pnpm-lock.yaml is missing snapshot '${current.snapshotKey}'`);
      continue;
    }
    for (const field of ["dependencies", "optionalDependencies"] as const) {
      for (const [childDepName, childRawRef] of Object.entries(snapshot[field] ?? {})) {
        const child = yield* parseLockedPackageRef(childDepName, childRawRef).pipe(Effect.option);
        if (Option.isNone(child)) {
          mismatches.push(
            `staged pnpm-lock.yaml edge '${current.packageName}@${current.version}>${childDepName}' has unsupported ref '${childRawRef}'`,
          );
          continue;
        }
        const edgeKey = `${current.packageName}@${current.version}>${childDepName}`;
        const actualTarget = `${child.value.packageName}@${child.value.version}`;
        const expectedTarget = plan.edgeVersions.get(edgeKey);
        if (expectedTarget === undefined) {
          mismatches.push(
            `unexpected transitive edge '${edgeKey}' -> ${actualTarget} in staged pnpm-lock.yaml`,
          );
        } else if (expectedTarget !== actualTarget) {
          mismatches.push(
            `transitive drift on '${edgeKey}': staged ${actualTarget}, expected ${expectedTarget}`,
          );
        } else {
          queue.push(child.value);
        }
      }
    }
  }

  return mismatches;
});

/** Fail loudly if any staged package in node_modules (or the staged lockfile) drifts from pnpm-lock.yaml. */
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
    const manifestPath = path.join(nodeModulesRoot, depName, "package.json");
    if (!(yield* fs.exists(manifestPath))) {
      mismatches.push(
        `missing direct dependency '${depName}' (expected ${target.packageName}@${target.version})`,
      );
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
    }
  }

  const stagedLockfilePath = path.join(input.stageDir, "pnpm-lock.yaml");
  if (yield* fs.exists(stagedLockfilePath)) {
    const lockMismatches = yield* verifyStagedLockfileGraph(stagedLockfilePath, input.plan);
    mismatches.push(...lockMismatches);
  }

  if (mismatches.length > 0) {
    return yield* new StageLockfileMismatchError({
      stageDir: input.stageDir,
      mismatches: [...new Set(mismatches)].sort(),
    });
  }
});
