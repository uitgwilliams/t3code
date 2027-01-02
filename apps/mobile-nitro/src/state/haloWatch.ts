import { createHaloWatchAtoms } from "@t3tools/client-runtime/state/halo-watch";
import { connectionAtomRuntime } from "../connection/runtime.ts";

export const haloWatch = createHaloWatchAtoms(connectionAtomRuntime);
