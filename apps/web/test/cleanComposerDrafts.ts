import { test } from "vite-plus/test";

import { useComposerDraftStore } from "../src/composerDraftStore";

// ChatView specs share one store per file. An automatic fixture resets it before
// each test without loading the composer graph in unrelated browser specs.
export const testWithCleanComposerDrafts = test.extend(
  "cleanComposerDrafts",
  { auto: true },
  () => {
    for (const draft of Object.values(useComposerDraftStore.getState().draftsByThreadKey)) {
      for (const image of draft.images) URL.revokeObjectURL(image.previewUrl);
    }
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
    // Cancel the debounced write queued by setState.
    useComposerDraftStore.persist.clearStorage();
  },
);
