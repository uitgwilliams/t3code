import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { useEffect } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadFamilies } from "../../state/threads";

export function useProjectLeadFamilies(
  projects: readonly Pick<EnvironmentProject, "environmentId" | "leadThreadId">[],
) {
  const key = JSON.stringify(
    projects.flatMap((project) =>
      project.leadThreadId == null ? [] : [[project.environmentId, project.leadThreadId]],
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads saved leads and idle workers omitted from the live sidebar snapshot
  useEffect(() => {
    const refs = JSON.parse(key) as ReadonlyArray<
      readonly [
        EnvironmentProject["environmentId"],
        NonNullable<EnvironmentProject["leadThreadId"]>,
      ]
    >;
    const releases = refs.map(([environmentId, threadId]) =>
      threadFamilies.mount(appAtomRegistry, environmentId, threadId),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [key]);
}
