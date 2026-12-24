import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  preparePluginThreadAttachments,
  resolvePluginAttachmentCapabilities,
  uploadPluginThreadAttachments,
} from "./pluginThreadAttachments";

const ENV_ID = EnvironmentId.make("env-local");

describe("pluginThreadAttachments", () => {
  it("resolves attachment capabilities from server config and clamps maxFileBytes", () => {
    expect(resolvePluginAttachmentCapabilities(null)).toEqual({
      images: true,
      files: false,
      maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
    });

    const config = {
      environment: {
        capabilities: {
          fileAttachments: {
            maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES * 2,
          },
        },
      },
    } as unknown as ServerConfig;

    expect(resolvePluginAttachmentCapabilities(config)).toEqual({
      images: true,
      files: true,
      maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      maxFileBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
    });
  });

  it("classifies images and files, infers file MIME types, and enforces limits", async () => {
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    const logFile = new File(["error: boom\n"], "error.log", { type: "" });
    const prepared = await preparePluginThreadAttachments({
      attachments: [{ file: pngFile }, { file: logFile }],
      maxFileBytes: 1024 * 1024,
      prepareImage: async (file) => ({ ok: true, file, recompressed: false }),
    });

    expect(prepared).toHaveLength(2);
    expect(prepared[0]).toMatchObject({
      type: "image",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    });
    expect(prepared[1]).toMatchObject({
      type: "file",
      name: "error.log",
      mimeType: "application/octet-stream",
      sizeBytes: 12,
    });

    await expect(
      preparePluginThreadAttachments({
        attachments: [{ file: logFile }],
        maxFileBytes: undefined,
      }),
    ).rejects.toThrow(/file attachments/i);

    await expect(
      preparePluginThreadAttachments({
        attachments: [{ file: new File([], "empty.txt", { type: "text/plain" }) }],
        maxFileBytes: 1024,
      }),
    ).rejects.toThrow(/empty/i);
  });

  it("uploads prepared attachments and cleans up earlier uploads when a later upload fails", async () => {
    const pngFile = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
    const txtFile = new File(["hello"], "notes.txt", { type: "text/plain" });

    const uploadOne = vi.fn().mockResolvedValueOnce("att-1").mockResolvedValueOnce("att-2");
    const deletePending = vi.fn();

    const success = await uploadPluginThreadAttachments({
      environmentId: ENV_ID,
      attachments: [{ file: pngFile }, { file: txtFile }],
      maxFileBytes: 1024,
      deps: {
        canOperate: () => true,
        prepareImage: async (file) => ({ ok: true, file, recompressed: false }),
        uploadOne,
        deletePending,
      },
    });

    expect(success.uploadedIds).toEqual(["att-1", "att-2"]);
    expect(success.attachments).toEqual([
      { type: "image", id: "att-1", name: "a.png", mimeType: "image/png", sizeBytes: 3 },
      { type: "file", id: "att-2", name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 },
    ]);
    expect(deletePending).not.toHaveBeenCalled();

    const uploadOnePartial = vi
      .fn()
      .mockResolvedValueOnce("att-orphan")
      .mockRejectedValueOnce(new Error("network down"));

    await expect(
      uploadPluginThreadAttachments({
        environmentId: ENV_ID,
        attachments: [{ file: pngFile }, { file: txtFile }],
        maxFileBytes: 1024,
        deps: {
          canOperate: () => true,
          prepareImage: async (file) => ({ ok: true, file, recompressed: false }),
          uploadOne: uploadOnePartial,
          deletePending,
        },
      }),
    ).rejects.toThrow("network down");

    expect(deletePending).toHaveBeenCalledTimes(1);
    expect(deletePending).toHaveBeenCalledWith(ENV_ID, "att-orphan");
  });
});
