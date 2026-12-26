import { wholeUploadPercent } from "@t3tools/client-runtime/upload-progress";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, type Msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

export type ReadyAttachmentUpload = {
  readonly status: "ready";
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
};

export type AttachmentUploadState =
  | {
      readonly status: "uploading";
      readonly environmentId: EnvironmentId;
      readonly progress: number;
      readonly previous?: ReadyAttachmentUpload;
    }
  | ReadyAttachmentUpload
  | {
      readonly status: "failed";
      readonly environmentId: EnvironmentId;
      readonly reason: string;
      /** `reason` as a `msg()`, so the composer shows it in the current language. */
      readonly reasonMessage?: string | Msg;
      /** Retry/release deletes this id; never use a persisted draft attachment id. */
      readonly attachmentId?: string;
      readonly previous?: ReadyAttachmentUpload;
    };

export function attachmentUploadFailureText(
  upload: Extract<AttachmentUploadState, { status: "failed" }>,
  resolve: MessageResolver,
): string {
  return upload.reasonMessage === undefined ? upload.reason : resolve(upload.reasonMessage);
}

export function attachmentUploadBlockReason(
  input: {
    readonly imageIds: ReadonlyArray<string>;
    readonly uploadsByImageId: Readonly<Record<string, AttachmentUploadState>>;
    readonly environmentId: EnvironmentId;
  },
  resolve: MessageResolver = mSource,
): string | null {
  let pending = 0;

  for (const imageId of input.imageIds) {
    const upload = input.uploadsByImageId[imageId];
    // Send retries failed uploads, so they must not disable it.
    if (upload?.status === "failed" && upload.environmentId === input.environmentId) continue;
    if (upload?.status !== "ready" || upload.environmentId !== input.environmentId) {
      pending += 1;
    }
  }

  if (pending > 0) {
    return pending === 1
      ? resolve(msg("Attachment still uploading"))
      : resolve(msg("Attachments still uploading"));
  }
  return null;
}

export function formatAttachmentUploadProgress(progress: number): string {
  return `${wholeUploadPercent(progress)}%`;
}

/** Uploads still in flight for a sent message, with the message's overall progress as a whole percent. */
export function summarizeMessageUploads(
  attachmentIds: ReadonlyArray<string>,
  uploadsByImageId: Readonly<Record<string, AttachmentUploadState>>,
): { readonly pending: number; readonly percent: number } | null {
  let pending = 0;
  let tracked = 0;
  let progress = 0;
  for (const id of attachmentIds) {
    const upload = uploadsByImageId[id];
    if (upload === undefined || upload.status === "failed") continue;
    tracked += 1;
    if (upload.status !== "uploading") {
      // Finished uploads count as done so the percent never falls when one completes.
      progress += 1;
      continue;
    }
    pending += 1;
    progress += Math.max(0, Math.min(1, Number.isFinite(upload.progress) ? upload.progress : 0));
  }
  return pending === 0 ? null : { pending, percent: Math.floor((progress / tracked) * 100) };
}
