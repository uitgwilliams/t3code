import type * as Atom from "effect/reactivity/Atom";
import { vi } from "vite-plus/test";

import { appAtomRegistry } from "../src/rpc/atomRegistry";

export function stubAppAtom<A>(atom: Atom.Atom<A>, value: A) {
  const read = vi.spyOn(atom, "read").mockReturnValue(value);
  appAtomRegistry.refresh(atom);
  return {
    set(value: A) {
      read.mockReturnValue(value);
      appAtomRegistry.refresh(atom);
    },
    [Symbol.dispose]() {
      read.mockRestore();
      appAtomRegistry.refresh(atom);
    },
  };
}
