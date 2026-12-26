import { useEffect } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSnapshotAtom } from "../../state/shell";
import { threadFamilies } from "../../state/threads";
import type { LeadThread } from "./projectLead.logic";

const olderSettledCutBySnapshotAtom = new WeakMap<
  Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  Atom.Atom<number>
>();

function olderSettledCutAtom(snapshotAtom: Atom.Atom<OrchestrationV2ShellSnapshot | null>) {
  let derived = olderSettledCutBySnapshotAtom.get(snapshotAtom);
  if (!derived) {
    derived = Atom.make((get) => get(snapshotAtom)?.olderSettled?.asOfSequence ?? 0).pipe(
      Atom.withLabel("sidebar-lead-older-settled-cut"),
    );
    olderSettledCutBySnapshotAtom.set(snapshotAtom, derived);
  }
  return derived;
}

export function useSidebarThreadFamily(
  thread: Pick<LeadThread, "id" | "environmentId">,
  enabled: boolean,
) {
  const { environmentId, id } = thread;
  const olderSettledCut = useAtomValue(olderSettledCutAtom(environmentSnapshotAtom(environmentId)));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the thread family only while enabled and retries failed or stale reads
  useEffect(() => {
    if (!enabled) return;
    const release = threadFamilies.mount(appAtomRegistry, environmentId, id);
    if (olderSettledCut > 0) {
      const read = appAtomRegistry.get(threadFamilies.familyAtom(environmentId, id));
      if (
        !read.waiting &&
        AsyncResult.isSuccess(read) &&
        read.value.snapshotSequence < olderSettledCut
      ) {
        threadFamilies.refresh(appAtomRegistry, environmentId, id);
      }
    }
    return release;
  }, [enabled, environmentId, id, olderSettledCut]);
}
