import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import {
  clampFileAttachmentUploadBytes,
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  formatAttachmentSize,
  runAttachmentUploadCycle,
} from "@t3tools/client-runtime/state/attachments";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import { msg } from "gt-react";

import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  normalizeComposerImageFileMimeType,
} from "~/components/chat/composerAttachmentFiles";
import { m } from "./pluginI18n";
import { getFormattingLocale } from "~/i18n/runtime";
import { prepareImageForAttachment } from "~/lib/imageCompression";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { attachmentEnvironment } from "~/state/attachments";
import { readEnvironmentScope, readPreparedConnection } from "~/state/session";

import type { PluginHostAttachmentCapabilities, PluginThreadAttachmentInput } from "./pluginTypes";

const UPLOAD_TIMEOUT_MS = 30_000;
const MAX_ATTACHMENT_NAME_LENGTH = 255;
const MAX_TOTAL_IMAGE_BYTES = 80 * 1024 * 1024;

export interface PreparedPluginAttachment {
  readonly type: "image" | "file";
  readonly file: File;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface PluginAttachmentUploadDeps {
  readonly canOperate?: (environmentId: EnvironmentId) => boolean;
  readonly prepareImage?: typeof prepareImageForAttachment;
  readonly uploadOne?: (input: {
    readonly environmentId: EnvironmentId;
    readonly attachment: PreparedPluginAttachment;
  }) => Promise<string>;
  readonly deletePending?: (environmentId: EnvironmentId, attachmentId: string) => void;
}

export function resolvePluginAttachmentCapabilities(
  serverConfig: ServerConfig | null | undefined,
): PluginHostAttachmentCapabilities {
  const rawMaxFileBytes = serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const maxFileBytes =
    typeof rawMaxFileBytes === "number" && Number.isFinite(rawMaxFileBytes) && rawMaxFileBytes > 0
      ? clampFileAttachmentUploadBytes(rawMaxFileBytes)
      : undefined;

  return {
    images: true,
    files: maxFileBytes !== undefined,
    maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
    maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  };
}

function sanitizeAttachmentName(rawName: string | undefined, fallback: string): string {
  const trimmed = (rawName ?? "").trim();
  const baseName = trimmed.length > 0 ? trimmed : fallback;
  if (baseName.length <= MAX_ATTACHMENT_NAME_LENGTH) {
    return baseName;
  }
  const dotIndex = baseName.lastIndexOf(".");
  const ext = dotIndex > 0 && baseName.length - dotIndex <= 16 ? baseName.slice(dotIndex) : "";
  const stemBudget = Math.max(1, MAX_ATTACHMENT_NAME_LENGTH - ext.length);
  const stem = baseName.slice(0, stemBudget);
  const safeStem = /[\uD800-\uDBFF]$/.test(stem) ? stem.slice(0, -1) : stem;
  return `${safeStem}${ext}`;
}

export async function preparePluginThreadAttachments(input: {
  readonly attachments: ReadonlyArray<PluginThreadAttachmentInput>;
  readonly maxFileBytes: number | undefined;
  readonly prepareImage?: typeof prepareImageForAttachment;
}): Promise<ReadonlyArray<PreparedPluginAttachment>> {
  const { attachments, maxFileBytes, prepareImage = prepareImageForAttachment } = input;
  if (attachments.length === 0) {
    return [];
  }
  if (attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    throw new Error(
      m(
        msg`You can attach up to ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
      ),
    );
  }

  const prepared: PreparedPluginAttachment[] = [];
  let totalImageBytes = 0;

  for (const [index, item] of attachments.entries()) {
    const rawFile = item.file;
    if (!(rawFile instanceof Blob)) {
      throw new Error(m(msg("Invalid attachment file.")));
    }
    const displayName = sanitizeAttachmentName(
      item.name ?? (rawFile instanceof File ? rawFile.name : undefined),
      `attachment-${index + 1}`,
    );
    const effectiveMime = item.mimeType?.trim() || rawFile.type;
    const normalizedSource =
      rawFile instanceof File && rawFile.name === displayName && rawFile.type === effectiveMime
        ? rawFile
        : new File([rawFile], displayName, {
            type: effectiveMime,
            lastModified: rawFile instanceof File ? rawFile.lastModified : Date.now(),
          });

    if (normalizedSource.size <= 0) {
      throw new Error(m(msg`'${{ name: displayName }}' is empty and cannot be attached.`));
    }

    const classification = classifyComposerAttachmentFile(normalizedSource);
    if (classification === "unsupported-image") {
      throw new Error(
        m(
          msg`'${{ name: displayName }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`,
        ),
      );
    }

    if (classification === "image") {
      const normalizedImage = normalizeComposerImageFileMimeType(normalizedSource);
      const compressed = await prepareImage(normalizedImage, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
      if (!compressed.ok) {
        throw new Error(
          compressed.reason === "unreadable"
            ? m(msg`'${{ name: displayName }}' could not be read as an image.`)
            : m(msg`'${{ name: displayName }}' is too large to attach, even after compression.`),
        );
      }
      const supportedMime = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
        (candidate) => candidate === compressed.file.type.toLowerCase(),
      );
      if (!supportedMime) {
        throw new Error(
          m(
            msg`'${{ name: displayName }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`,
          ),
        );
      }
      if (compressed.file.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        throw new Error(
          m(
            msg`'${{ name: displayName }}' exceeds the ${{ limit: formatAttachmentSize(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, m, getFormattingLocale()) }} image limit.`,
          ),
        );
      }
      totalImageBytes += compressed.file.size;
      if (totalImageBytes > MAX_TOTAL_IMAGE_BYTES) {
        throw new Error(
          m(
            msg`Attached images exceed the ${{ limit: formatAttachmentSize(MAX_TOTAL_IMAGE_BYTES, m, getFormattingLocale()) }} total limit.`,
          ),
        );
      }
      prepared.push({
        type: "image",
        file: compressed.file,
        name: sanitizeAttachmentName(compressed.file.name, displayName),
        mimeType: supportedMime,
        sizeBytes: compressed.file.size,
      });
      continue;
    }

    if (maxFileBytes === undefined) {
      throw new Error(
        m(msg("This server does not accept file attachments right now. Remove the files to send.")),
      );
    }
    if (normalizedSource.size > maxFileBytes) {
      throw new Error(fileAttachmentTooLargeMessage(displayName, maxFileBytes, m));
    }

    const fileMimeType = composerFileAttachmentMimeType(normalizedSource).toLowerCase();
    prepared.push({
      type: "file",
      file: normalizedSource,
      name: displayName,
      mimeType: fileMimeType,
      sizeBytes: normalizedSource.size,
    });
  }

  return prepared;
}

async function postAttachmentBytes(input: {
  readonly url: string;
  readonly file: File;
  readonly mimeType: string;
  readonly signal: AbortSignal;
}): Promise<void> {
  const timeoutController = new AbortController();
  const timer = globalThis.setTimeout(() => timeoutController.abort(), UPLOAD_TIMEOUT_MS);
  const onAbort = () => timeoutController.abort();
  input.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(input.url, {
      method: "POST",
      headers: { "Content-Type": input.mimeType },
      body: input.file,
      signal: timeoutController.signal,
    });
    if (!response.ok) {
      throw new Error(m(msg`Upload rejected (${{ status: response.status }})`));
    }
  } finally {
    globalThis.clearTimeout(timer);
    input.signal.removeEventListener("abort", onAbort);
  }
}

async function defaultUploadOne(input: {
  readonly environmentId: EnvironmentId;
  readonly attachment: PreparedPluginAttachment;
}): Promise<string> {
  const { environmentId, attachment } = input;
  const result = await Effect.runPromise(
    runAttachmentUploadCycle({
      registry: appAtomRegistry,
      createUploadUrl: attachmentEnvironment.createUploadUrl,
      remove: attachmentEnvironment.remove,
      environmentId,
      upload: {
        ...(attachment.type === "file" ? { type: "file" as const } : {}),
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      },
      resolveUploadUrl: (relativeUrl) => {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
          return null;
        }
        const connection = readPreparedConnection(environmentId);
        return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
      },
      transport: (url) =>
        Effect.tryPromise({
          try: (signal) =>
            postAttachmentBytes({
              url,
              file: attachment.file,
              mimeType: attachment.mimeType,
              signal,
            }),
          catch: attachmentUploadError,
        }),
    }),
  );

  if (result.status === "uploaded") {
    return result.attachmentId;
  }
  if (result.step === "mint") {
    throw new Error(m(msg("Upload could not start")));
  }
  if (result.step === "resolve-url") {
    throw new Error(m(msg("This connection cannot upload attachments.")));
  }
  const cause =
    result.error && typeof result.error === "object" && "cause" in result.error
      ? (result.error as { readonly cause?: unknown }).cause
      : result.error;
  throw cause instanceof Error ? cause : new Error(m(msg("Attachment upload failed.")));
}

export function cleanupPendingPluginAttachments(
  environmentId: EnvironmentId,
  attachmentIds: ReadonlyArray<string>,
  deletePending?: (environmentId: EnvironmentId, attachmentId: string) => void,
): void {
  if (attachmentIds.length === 0) return;
  if (!deletePending && !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    return;
  }
  for (const attachmentId of attachmentIds) {
    if (deletePending) {
      deletePending(environmentId, attachmentId);
    } else {
      deletePendingAttachmentUpload({
        registry: appAtomRegistry,
        remove: attachmentEnvironment.remove,
        environmentId,
        attachmentId,
      });
    }
  }
}

export async function uploadPluginThreadAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<PluginThreadAttachmentInput> | undefined;
  readonly maxFileBytes: number | undefined;
  readonly deps?: PluginAttachmentUploadDeps;
}): Promise<{
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly uploadedIds: ReadonlyArray<string>;
}> {
  const { environmentId, attachments, maxFileBytes, deps } = input;
  if (!attachments || attachments.length === 0) {
    return { attachments: [], uploadedIds: [] };
  }

  const canOperate =
    deps?.canOperate ??
    ((envId: EnvironmentId) => readEnvironmentScope(envId, AuthOrchestrationOperateScope));
  if (!canOperate(environmentId)) {
    throw new Error(m(msg("This connection cannot upload attachments.")));
  }

  const prepared = await preparePluginThreadAttachments({
    attachments,
    maxFileBytes,
    ...(deps?.prepareImage ? { prepareImage: deps.prepareImage } : {}),
  });

  const uploadOne = deps?.uploadOne ?? defaultUploadOne;
  const uploaded: ChatAttachment[] = [];
  const uploadedIds: string[] = [];

  try {
    for (const attachment of prepared) {
      const attachmentId = await uploadOne({ environmentId, attachment });
      uploadedIds.push(attachmentId);
      uploaded.push({
        type: attachment.type,
        id: attachmentId,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      });
    }
    return { attachments: uploaded, uploadedIds };
  } catch (error) {
    cleanupPendingPluginAttachments(environmentId, uploadedIds, deps?.deletePending);
    throw error;
  }
}
