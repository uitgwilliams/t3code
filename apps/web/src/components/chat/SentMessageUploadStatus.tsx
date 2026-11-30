import { useGT } from "gt-react";
import { useShallow } from "zustand/react/shallow";

import { cn } from "../../lib/utils";

import { useAttachmentUploadProgress } from "../../hooks/useAttachmentUploadProgress";
import { useDelayedStatus } from "../../hooks/useDelayedStatus";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { summarizeMessageUploads } from "../../lib/attachmentUploadState";

// A sent message's attachments keep their composer ids until the turn starts, so the
// upload store only knows the optimistic row.
export function SentImageUploadOverlay({ id, atTop }: { id: string; atTop: boolean }) {
  const upload = useAttachmentUploadStore((state) => state.uploadsByImageId[id]);
  const label = useAttachmentUploadProgress(id, upload);
  if (label === null || upload?.status !== "uploading") return null;
  return (
    <span
      className={cn(
        "pointer-events-none absolute inset-x-0 z-20 overflow-hidden bg-background/85 px-1 py-0.5 text-center text-2xs text-foreground tabular-nums",
        // SnapShot tiles keep their caption on the bottom edge.
        atTop ? "top-0" : "bottom-0",
      )}
    >
      <span
        aria-hidden
        className="absolute inset-y-0 start-0 bg-primary/20"
        style={{ width: `${Math.floor(Math.max(0, Math.min(1, upload.progress)) * 100)}%` }}
      />
      <span className="relative">{label}</span>
    </span>
  );
}

export function SentMessageUploadStatus({
  attachmentIds,
  imagesOnly,
}: {
  attachmentIds: ReadonlyArray<string>;
  imagesOnly: boolean;
}) {
  const gt = useGT();
  const summary = useAttachmentUploadStore(
    useShallow((state) => summarizeMessageUploads(attachmentIds, state.uploadsByImageId)),
  );
  const shown = useDelayedStatus(
    `sent-upload:${attachmentIds.join(",")}`,
    summary === null ? null : true,
    150,
  );
  const label = summary === null || !shown ? null : uploadStatusLabel(gt, summary, imagesOnly);
  // Mounted before it has text so screen readers announce the first update.
  return (
    <p role="status" className="me-1 text-muted-foreground text-xs tabular-nums empty:hidden">
      {label}
    </p>
  );
}

function uploadStatusLabel(
  gt: ReturnType<typeof useGT>,
  summary: { pending: number; percent: number },
  imagesOnly: boolean,
) {
  const count = summary.pending;
  const percent = `${summary.percent}%`;
  return summary.percent === 0
    ? imagesOnly
      ? gt("Sending · uploading {count, plural, =1 {1 image} other {{count} images}}…", {
          count,
        })
      : gt("Sending · uploading {count, plural, =1 {1 attachment} other {{count} attachments}}…", {
          count,
        })
    : imagesOnly
      ? gt("Sending · uploading {count, plural, =1 {1 image} other {{count} images}} ({percent})", {
          count,
          percent,
        })
      : gt(
          "Sending · uploading {count, plural, =1 {1 attachment} other {{count} attachments}} ({percent})",
          { count, percent },
        );
}
