export interface HaloWatchDocument {
  readonly senderId: number;
  readonly frame: object;
  readonly grant: string;
}

export function makeHaloWatchDocuments(dependencies: {
  readonly isCurrent: (document: HaloWatchDocument) => boolean;
  readonly register: (
    authorized: (senderId: number, frame: unknown, grant: unknown) => boolean,
  ) => Promise<() => Promise<void>>;
  readonly stop: () => Promise<void>;
  readonly publish: (document: HaloWatchDocument, grant: string | null) => void;
}) {
  let bundled = false;
  let generation = 0;
  let active: HaloWatchDocument | undefined;
  let dispose: (() => Promise<void>) | undefined;
  let queue = Promise.resolve();

  const invalidate = () => {
    generation += 1;
    const previous = active;
    active = undefined;
    if (previous && dependencies.isCurrent(previous)) {
      try {
        dependencies.publish(previous, null);
      } catch {
        // Chromium can destroy the frame between the check and the send.
      }
    }
    queue = queue.then(async () => {
      const close = dispose;
      dispose = undefined;
      try {
        await close?.();
      } finally {
        await dependencies.stop();
      }
    });
    return queue;
  };

  return {
    allowBundled: () => {
      bundled = true;
    },
    isBundled: () => bundled,
    generation: () => generation,
    invalidate,
    revoke: () => {
      bundled = false;
      return invalidate();
    },
    commit: (document: HaloWatchDocument, committedGeneration: number) => {
      const current = () =>
        bundled && generation === committedGeneration && dependencies.isCurrent(document);
      queue = queue.then(async () => {
        if (!current() || active) return;
        try {
          dispose = await dependencies.register(
            (senderId, frame, grant) =>
              active === document &&
              document.senderId === senderId &&
              document.frame === frame &&
              document.grant === grant &&
              current(),
          );
          if (!current()) {
            await dispose();
            dispose = undefined;
            return;
          }
          active = document;
          dependencies.publish(document, document.grant);
        } catch {
          active = undefined;
          const close = dispose;
          dispose = undefined;
          await close?.();
        }
      });
      return queue;
    },
  };
}
