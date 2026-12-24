import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell, ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { ThreadTag } from "@t3tools/contracts/threadTags";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import type * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import type * as ServerSettings from "./serverSettings.ts";

export const SCHEDULED_TASK_GROUP_NAME = "定时任务";
const CT_THREAD_GROUPS_ENABLED_MARKER = "ct-thread-groups-enabled-v1";

const LEGACY_THREAD_GROUP_TAG_PREFIX = "group:";
const MAX_THREAD_GROUP_NAME_LENGTH = 80;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;

const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const MASK_64_BIT = 0xffffffffffffffffn;

function truncateUtf16Safe(input: string, maxLength: number): string {
  if (input.length <= maxLength) {
    return input;
  }
  let end = maxLength;
  const lastCodeUnit = input.charCodeAt(end - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return input.slice(0, end).trimEnd();
}

export function normalizeCtThreadGroupName(raw: string): string | null {
  let cleaned = raw.replace(CONTROL_CHARS_RE, " ").trim();
  if (cleaned.toLowerCase().startsWith(LEGACY_THREAD_GROUP_TAG_PREFIX)) {
    cleaned = cleaned.slice(LEGACY_THREAD_GROUP_TAG_PREFIX.length).trim();
  }
  if (cleaned.length === 0) {
    return null;
  }
  const truncated = truncateUtf16Safe(cleaned, MAX_THREAD_GROUP_NAME_LENGTH);
  return truncated.length > 0 ? truncated : null;
}

export function deterministicCtThreadGroupId(normalizedName: string): string {
  const bytes = new TextEncoder().encode(normalizedName.toLowerCase());
  let hash = FNV1A_64_OFFSET_BASIS;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * FNV1A_64_PRIME) & MASK_64_BIT;
  }
  return `ct-group-${hash.toString(16).padStart(16, "0")}`;
}

export function resolveNativeThreadGroup(
  rawName: string,
  existingGroups: ReadonlyArray<ThreadGroup>,
): ThreadGroup | null {
  const name = normalizeCtThreadGroupName(rawName);
  if (name === null) {
    return null;
  }
  const lowerName = name.toLowerCase();
  const byName = existingGroups.find((group) => group.name.trim().toLowerCase() === lowerName);
  if (byName) {
    return { id: byName.id, name: byName.name };
  }
  const deterministicId = deterministicCtThreadGroupId(name);
  const byId = existingGroups.find((group) => group.id === deterministicId);
  if (byId) {
    return { id: byId.id, name: byId.name };
  }
  return { id: deterministicId, name };
}

function collectGroupsFromThreads(
  threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "group">>,
): Array<ThreadGroup> {
  const seen = new Set<string>();
  const groups: Array<ThreadGroup> = [];
  for (const thread of threads) {
    const group = thread.group;
    if (!group || seen.has(group.id)) {
      continue;
    }
    seen.add(group.id);
    groups.push({ id: group.id, name: group.name });
  }
  return groups;
}

export function parseLegacyGroupTags(tags: ReadonlyArray<ThreadTag> | undefined): {
  readonly groupName: string | null;
  readonly legacyTags: ReadonlyArray<ThreadTag>;
} {
  if (!tags || tags.length === 0) {
    return { groupName: null, legacyTags: [] };
  }
  const legacyTags: Array<ThreadTag> = [];
  let groupName: string | null = null;
  for (const tag of tags) {
    if (!tag.toLowerCase().startsWith(LEGACY_THREAD_GROUP_TAG_PREFIX)) {
      continue;
    }
    legacyTags.push(tag);
    const parsed = normalizeCtThreadGroupName(tag);
    if (parsed !== null) {
      groupName = parsed;
    }
  }
  return { groupName, legacyTags };
}

type GroupDispatchBackend = Pick<
  ThreadManagementService.ThreadManagementService["Service"],
  "dispatch"
> & {
  readonly readShellSnapshot?: ThreadManagementService.ThreadManagementService["Service"]["readShellSnapshot"];
};

export const resolveAndApplyThreadGroup = Effect.fn("ctThreadGroups.resolveAndApplyThreadGroup")(
  function* (
    backend: GroupDispatchBackend,
    input: {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly groupName: string;
    },
  ) {
    const normalizedName = normalizeCtThreadGroupName(input.groupName);
    if (normalizedName === null) {
      return null;
    }
    let existingGroups: ReadonlyArray<ThreadGroup> = [];
    if (typeof backend.readShellSnapshot === "function") {
      const snapshot = yield* Effect.flatten(backend.readShellSnapshot()).pipe(
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (snapshot !== null) {
        existingGroups = collectGroupsFromThreads(snapshot.threads);
      }
    }
    const group = resolveNativeThreadGroup(normalizedName, existingGroups);
    if (group === null) {
      return null;
    }
    yield* backend.dispatch({
      type: "thread.group.set",
      commandId: input.commandId,
      threadId: input.threadId,
      group,
    });
    return group;
  },
);

type MigrationOrchestrator = Pick<
  Orchestrator.OrchestratorV2["Service"],
  "readShellSnapshot" | "dispatch"
>;

export interface LegacyGroupTagMigrationSummary {
  readonly migratedThreadCount: number;
  readonly clearedTagCount: number;
  readonly failedCommandCount: number;
}

export const migrateLegacyGroupTagsToNativeGroups = Effect.fn(
  "ctThreadGroups.migrateLegacyGroupTagsToNativeGroups",
)(function* (orchestrator: MigrationOrchestrator) {
  const randomUUID = (yield* SecureRandom.SecureRandom).uuidV4();
  const snapshot = yield* Effect.flatten(orchestrator.readShellSnapshot());
  const knownGroups = collectGroupsFromThreads(snapshot.threads);
  let migratedThreadCount = 0;
  let clearedTagCount = 0;
  let failedCommandCount = 0;

  for (const thread of snapshot.threads) {
    const { groupName, legacyTags } = parseLegacyGroupTags(thread.tags);
    if (legacyTags.length === 0) {
      continue;
    }

    let groupReady = thread.group !== null && thread.group !== undefined;
    if (!groupReady && groupName !== null) {
      const targetGroup = resolveNativeThreadGroup(groupName, knownGroups);
      if (targetGroup !== null) {
        const applied = yield* orchestrator
          .dispatch({
            type: "thread.group.set",
            commandId: CommandId.make(`ct-migrate-group:${yield* randomUUID}`),
            threadId: thread.id,
            group: targetGroup,
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to migrate legacy group tag to native thread group", {
                threadId: thread.id,
                groupName,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false)),
            ),
          );
        if (applied) {
          groupReady = true;
          migratedThreadCount += 1;
          if (!knownGroups.some((existing) => existing.id === targetGroup.id)) {
            knownGroups.push(targetGroup);
          }
        } else {
          failedCommandCount += 1;
        }
      }
    }

    if (!groupReady && groupName !== null) {
      continue;
    }

    for (const legacyTag of legacyTags) {
      const cleared = yield* orchestrator
        .dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`ct-migrate-group-untag:${yield* randomUUID}`),
          threadId: thread.id,
          tag: legacyTag,
          tagged: false,
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to clear legacy group tag after migration", {
              threadId: thread.id,
              tag: legacyTag,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
          ),
        );
      if (cleared) {
        clearedTagCount += 1;
      } else {
        failedCommandCount += 1;
      }
    }
  }

  const summary: LegacyGroupTagMigrationSummary = {
    migratedThreadCount,
    clearedTagCount,
    failedCommandCount,
  };
  if (migratedThreadCount > 0 || clearedTagCount > 0 || failedCommandCount > 0) {
    yield* Effect.logInfo("Migrated legacy CT group tags to native thread groups", summary);
  }
  return summary;
});

type StartupServerSettings = Pick<
  ServerSettings.ServerSettingsService["Service"],
  "getSettings"
> & {
  readonly updateSettings?: ServerSettings.ServerSettingsService["Service"]["updateSettings"];
};

export interface CtThreadGroupsStartupSummary extends LegacyGroupTagMigrationSummary {
  readonly autoEnabledThreadGroups: boolean;
  readonly skippedBecauseDisabled: boolean;
}

const writeMarkerFile = Effect.fn("ctThreadGroups.writeMarkerFile")(function* (
  fs: FileSystem.FileSystem,
  stateDir: string,
  markerPath: string,
) {
  yield* fs.makeDirectory(stateDir, { recursive: true }).pipe(
    Effect.andThen(fs.writeFileString(markerPath, "1\n")),
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to write CT thread groups initialization marker", {
        markerPath,
        cause: Cause.pretty(cause),
      }),
    ),
  );
});

export const initializeCtThreadGroupsOnStartup = Effect.fn(
  "ctThreadGroups.initializeCtThreadGroupsOnStartup",
)(function* (input: {
  readonly orchestrator: MigrationOrchestrator;
  readonly serverSettings: StartupServerSettings;
  readonly stateDir: string;
}): Effect.fn.Return<
  CtThreadGroupsStartupSummary,
  never,
  FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const markerPath = path.join(input.stateDir, CT_THREAD_GROUPS_ENABLED_MARKER);
  const markerExists = yield* fs.exists(markerPath).pipe(Effect.orElseSucceed(() => false));
  const settings = yield* input.serverSettings.getSettings.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to read server settings during CT thread group initialization", {
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(null)),
    ),
  );
  if (settings === null) {
    return {
      autoEnabledThreadGroups: false,
      skippedBecauseDisabled: true,
      migratedThreadCount: 0,
      clearedTagCount: 0,
      failedCommandCount: 0,
    };
  }

  let threadGroupsEnabled = settings.threadGroupsEnabled;
  let autoEnabledThreadGroups = false;

  if (!markerExists) {
    if (!threadGroupsEnabled && typeof input.serverSettings.updateSettings === "function") {
      const updated = yield* input.serverSettings
        .updateSettings({ threadGroupsEnabled: true })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to auto-enable Thread groups on first CT Code startup", {
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(null)),
          ),
        );
      if (updated?.threadGroupsEnabled === true) {
        threadGroupsEnabled = true;
        autoEnabledThreadGroups = true;
        yield* writeMarkerFile(fs, input.stateDir, markerPath);
      }
    } else if (threadGroupsEnabled) {
      yield* writeMarkerFile(fs, input.stateDir, markerPath);
    }
  }

  if (!threadGroupsEnabled) {
    return {
      autoEnabledThreadGroups,
      skippedBecauseDisabled: true,
      migratedThreadCount: 0,
      clearedTagCount: 0,
      failedCommandCount: 0,
    };
  }

  const migration = yield* migrateLegacyGroupTagsToNativeGroups(input.orchestrator).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to migrate legacy CT group tags", {
        cause: Cause.pretty(cause),
      }).pipe(
        Effect.as({
          migratedThreadCount: 0,
          clearedTagCount: 0,
          failedCommandCount: 0,
        }),
      ),
    ),
  );
  return {
    autoEnabledThreadGroups,
    skippedBecauseDisabled: false,
    ...migration,
  };
});
