import { useGT } from "gt-react";

import {
  type AttachmentUploadState,
  formatAttachmentUploadProgress,
} from "../lib/attachmentUploadState";
import { useDelayedStatus } from "./useDelayedStatus";

export function useAttachmentUploadProgress(
  key: string,
  upload: AttachmentUploadState | undefined,
) {
  const gt = useGT();
  const uploading = upload?.status === "uploading";
  const shown = useDelayedStatus(
    `${key}:${upload?.environmentId ?? ""}:${uploading ? "uploading" : "idle"}`,
    uploading ? true : null,
    150,
  );
  if (!uploading || !shown) return null;
  // Behind a tunnel the first progress event can take seconds; a frozen 0% reads as stuck.
  return formatAttachmentUploadProgress(upload.progress) === "0%"
    ? gt("Uploading…", { $context: "attachment upload status before any progress is reported" })
    : formatAttachmentUploadProgress(upload.progress);
}
