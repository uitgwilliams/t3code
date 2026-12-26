import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { attachmentUploadBlockReason, summarizeMessageUploads } from "./attachmentUploadState";

const environmentId = EnvironmentId.make("environment-1");

describe("attachmentUploadBlockReason", () => {
  it("does not accept an upload from another environment", () => {
    expect(
      attachmentUploadBlockReason({
        imageIds: ["image-1"],
        environmentId,
        uploadsByImageId: {
          "image-1": {
            status: "ready",
            environmentId: EnvironmentId.make("environment-2"),
            attachmentId: "pending-1",
          },
        },
      }),
    ).toBe("Attachment still uploading");
  });
});

describe("summarizeMessageUploads", () => {
  it("counts this message's uploads in flight and counts finished ones as done", () => {
    const uploading = (progress: number) => ({
      status: "uploading" as const,
      environmentId,
      progress,
    });
    const uploadsByImageId = {
      a: uploading(0.2),
      b: uploading(0.55),
      c: { status: "ready" as const, environmentId, attachmentId: "pending-c" },
      other: uploading(0.9),
    };
    expect(summarizeMessageUploads(["a", "b", "c"], uploadsByImageId)).toEqual({
      pending: 2,
      percent: 58,
    });
    expect(summarizeMessageUploads(["c", "missing"], uploadsByImageId)).toBeNull();
  });
});
