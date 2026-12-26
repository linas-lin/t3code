import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { request } from "@t3tools/client-runtime/rpc";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import {
  createEnvironmentCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_RUNTIME_MODE,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { msg, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { resolveNativeThreadGroup } from "~/components/sidebar/threadGrouping";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useDiffPanelStore } from "~/diffPanelStore";
import { editorLabelForPlatform } from "~/editorLabels";
import { useOpenInPreferredEditor, usePreferredEditor } from "~/editorPreferences";
import { getRenderedAppearance, useTheme } from "~/hooks/useTheme";
import { m } from "./pluginI18n";
import { newMessageId, newProjectId, newThreadId, randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  readEnvironmentSupportsServerBrowser,
  useProjects,
  waitForProject,
} from "~/state/entities";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { previewEnvironment } from "~/state/preview";
import { projectEnvironment } from "~/state/projects";
import {
  environmentServerConfigsAtom,
  primaryServerConfigAtom,
  primaryServerProvidersAtom,
} from "~/state/server";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { vcsEnvironment } from "~/state/vcs";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { toastManager } from "../ui/toast";
import { createPluginApiFetch } from "./pluginClient";
import { pluginIntercom, type PluginIntercomHub, type TargetPluginLookup } from "./pluginIntercom";
import {
  resolvePluginAvailableContainers,
  resolvePluginSlotVisibility,
  usePluginStore,
  type OpenWorkspaceSettingsInput,
  type PluginStoreState,
} from "./pluginStore";
import {
  cleanupPendingPluginAttachments,
  resolvePluginAttachmentCapabilities,
  uploadPluginThreadAttachments,
} from "./pluginThreadAttachments";
import {
  CT_PLUGIN_API_VERSION,
  type CtPluginHostSdk,
  type PluginAuthBrowserHandle,
  type PluginAvailabilityInfo,
  type PluginHeaderInset,
  type PluginHostAttachmentCapabilities,
  type PluginHostMcpServerSummary,
  type PluginHostModel,
  type PluginHostModelOption,
  type PluginHostProject,
  type PluginHostProvider,
  type PluginHostThread,
  type PluginHostThreadStatus,
  type PluginHostWorkspaceSnapshot,
  type PluginNavigationEvent,
  type PluginNotificationSummary,
  type PluginOpenAuthBrowserRequest,
  type PluginOpenDiffRequest,
  type PluginOpenDiffResult,
  type PluginOpenInEditorResult,
  type PluginPrepareWorktreeRequest,
  type PluginPrepareWorktreeResult,
  type PluginRecordView,
  type PluginSendThreadRequest,
  type PluginSendThreadResult,
  type PluginStartThreadRequest,
  type PluginStartThreadResult,
  type PluginToastInput,
} from "./pluginTypes";

const createPluginThreadCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "plugin-host:commands:thread:create",
  execute: (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly branch: string | null;
    readonly worktreePath: string | null;
  }) =>
    request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
      type: "thread.create",
      commandId: CommandId.make(randomUUID()),
      createdBy: "user",
      creationSource: "web",
      ...input,
    }),
});

const EMPTY_PLUGIN_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(
  Object.freeze([]),
).pipe(Atom.withLabel("web-plugin-thread-shells:empty"));

const DRIVER_LABELS: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  claudeAgent: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  opencode: "OpenCode",
};

function normalizePath(path: string | null | undefined): string {
  return path ? path.replaceAll("\\", "/").replace(/\/+$/, "") : "";
}

function getPluginBoundWorkspaceRoot(
  plugins: ReadonlyArray<PluginRecordView>,
  pluginId: string,
): string | undefined {
  const plugin = plugins.find((item) => item.id === pluginId);
  const binding = plugin?.workspaceBinding;
  if (binding?.status !== "bound") return undefined;
  const root = binding.root?.trim();
  return root ? root : undefined;
}

function applyBoundWorkspaceToSnapshot(
  base: PluginHostWorkspaceSnapshot,
  boundWorkspaceRoot: string | undefined,
): PluginHostWorkspaceSnapshot {
  if (!boundWorkspaceRoot) {
    return base;
  }
  const normalizedBoundRoot = normalizePath(boundWorkspaceRoot);
  const matchedProject = normalizedBoundRoot
    ? base.projects.find((project) => normalizePath(project.cwd) === normalizedBoundRoot)
    : undefined;
  return {
    ...base,
    boundWorkspaceRoot,
    ...(matchedProject ? { defaultProjectId: matchedProject.id } : {}),
  };
}

export interface PluginStartThreadOptions {
  readonly defaultWorkspaceRoot?: string | undefined;
  readonly pluginId?: string | undefined;
}

export interface PluginSendThreadOptions {
  readonly pluginId?: string | undefined;
}

const SAFE_AUTH_PROFILE_ID_RE = /^ct-plugin-auth(?:-[a-z0-9_-]{1,40})?$/;
const SAFE_COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;

function validateAuthProxyServer(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx <= 0 || /[\s@/?#]/.test(trimmed.slice(schemeIdx + 3))) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "socks5:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname && parsed.pathname !== "/") return null;
  if (!parsed.port || !/^\d{1,5}$/.test(parsed.port)) return null;
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = parsed.hostname;
  if (!host || host === "." || host === ".." || host.includes("..")) return null;
  return trimmed;
}

function validateAuthBrowserUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    const encoded = parsed.toString();
    if (encoded.length > 2_048) return null;
    if (parsed.protocol === "https:") return encoded;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return encoded;
    }
    return null;
  } catch {
    return null;
  }
}

function openPluginAuthBrowser(
  pluginId: string,
  req: PluginOpenAuthBrowserRequest,
  hooks?: {
    readonly canOpenAuthBrowser?: (() => boolean) | undefined;
    readonly readAuthBrowserCookies?:
      | ((input: {
          readonly threadId: ThreadId;
          readonly url: string;
          readonly names: ReadonlyArray<string>;
        }) => Promise<Readonly<Record<string, string>>>)
      | undefined;
  },
): PluginAuthBrowserHandle | null {
  const safeUrl = validateAuthBrowserUrl(req.url);
  if (!safeUrl) return null;
  const available =
    hooks?.canOpenAuthBrowser !== undefined
      ? hooks.canOpenAuthBrowser()
      : (() => {
          const primaryEnvId = appAtomRegistry.get(primaryEnvironmentIdAtom);
          return Boolean(primaryEnvId && readEnvironmentSupportsServerBrowser(primaryEnvId));
        })();
  if (!available) {
    return null;
  }

  let safeProfileId: string | undefined;
  if (req.profileId !== undefined && req.profileId.trim().length > 0) {
    const candidate = req.profileId.trim();
    if (!SAFE_AUTH_PROFILE_ID_RE.test(candidate)) {
      return null;
    }
    safeProfileId = candidate;
  }

  let safeProxy: string | undefined;
  if (req.proxyServer !== undefined && req.proxyServer.trim().length > 0) {
    // Fail closed: never drop a requested proxy and silently connect directly.
    const validated = validateAuthProxyServer(req.proxyServer);
    if (!validated) return null;
    safeProxy = validated;
  }

  const sessionId = randomUUID();
  const threadId = ThreadId.make(`ct-plugin-auth:${sessionId}`);
  usePluginStore.getState().openAuthBrowser({
    id: sessionId,
    pluginId,
    url: safeUrl,
    ...(req.title?.trim() ? { title: req.title.trim() } : {}),
    ...(req.subtitle?.trim() ? { subtitle: req.subtitle.trim() } : {}),
    ...(safeProfileId ? { profileId: safeProfileId } : {}),
    ...(safeProxy ? { proxyServer: safeProxy } : {}),
  });
  return {
    close: () => {
      usePluginStore.getState().closeAuthBrowser({ sessionId, pluginId });
    },
    readCookies: async (names) => {
      const current = usePluginStore.getState().authBrowserSession;
      if (!current || current.id !== sessionId || current.pluginId !== pluginId) {
        return null;
      }
      const uniqueNames: string[] = [];
      const seen = new Set<string>();
      for (const rawName of names) {
        if (typeof rawName !== "string") continue;
        const trimmed = rawName.trim();
        if (
          !trimmed ||
          seen.has(trimmed) ||
          !SAFE_COOKIE_NAME_RE.test(trimmed) ||
          trimmed === "__proto__" ||
          trimmed === "constructor" ||
          trimmed === "prototype"
        ) {
          continue;
        }
        seen.add(trimmed);
        uniqueNames.push(trimmed);
        if (uniqueNames.length >= 16) break;
      }
      if (uniqueNames.length === 0) return {};
      const reader =
        hooks?.readAuthBrowserCookies ?? pluginHostBridge.actions.readAuthBrowserCookies;
      let result: Readonly<Record<string, string>>;
      try {
        result = await reader({ threadId, url: safeUrl, names: uniqueNames });
      } catch (error) {
        const afterErr = usePluginStore.getState().authBrowserSession;
        if (!afterErr || afterErr.id !== sessionId || afterErr.pluginId !== pluginId) {
          return null;
        }
        throw error;
      }
      const after = usePluginStore.getState().authBrowserSession;
      if (!after || after.id !== sessionId || after.pluginId !== pluginId) {
        return null;
      }
      return result;
    },
  };
}

export function buildPluginThreadMessageId(
  pluginId: string | undefined,
  skipPersonalContext?: boolean | undefined,
): MessageId {
  if (skipPersonalContext === false) {
    return newMessageId();
  }
  const normalized = pluginId?.trim().replace(/[:\s]+/g, "-") ?? "";
  const safePluginId = normalized.replace(/^-+|-+$/g, "") || "unknown";
  return MessageId.make(`plugin:${safePluginId}:msg:${randomUUID()}`);
}

export interface ResolvedStartThreadTargetProject {
  readonly projectId: EnvironmentProject["id"];
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
}

export async function resolveStartThreadTargetProject(params: {
  readonly req: Pick<PluginStartThreadRequest, "projectId" | "cwd">;
  readonly defaultWorkspaceRoot?: string | undefined;
  readonly environmentProjects: ReadonlyArray<
    Pick<EnvironmentProject, "id" | "workspaceRoot" | "defaultModelSelection">
  >;
  readonly defaultProjectId?: string | undefined;
  readonly ensureProjectForCwd: (cwd: string) => Promise<ResolvedStartThreadTargetProject>;
}): Promise<ResolvedStartThreadTargetProject | null> {
  const { req, environmentProjects, defaultProjectId, ensureProjectForCwd } = params;
  const explicitProjectId = req.projectId?.trim() || undefined;
  const explicitCwd = req.cwd?.trim() || undefined;
  const normalizedExplicitCwd = explicitCwd ? normalizePath(explicitCwd) : "";

  const existingExplicitProject =
    (explicitProjectId
      ? environmentProjects.find((project) => project.id === explicitProjectId)
      : undefined) ??
    (normalizedExplicitCwd
      ? environmentProjects.find(
          (project) => normalizePath(project.workspaceRoot) === normalizedExplicitCwd,
        )
      : undefined);

  if (existingExplicitProject) {
    return {
      projectId: existingExplicitProject.id,
      workspaceRoot: existingExplicitProject.workspaceRoot,
      defaultModelSelection: existingExplicitProject.defaultModelSelection,
    };
  }

  if (explicitCwd && normalizedExplicitCwd) {
    return ensureProjectForCwd(explicitCwd);
  }

  const defaultWorkspaceRoot =
    !explicitProjectId && !explicitCwd
      ? params.defaultWorkspaceRoot?.trim() || undefined
      : undefined;
  const normalizedDefaultWorkspaceRoot = defaultWorkspaceRoot
    ? normalizePath(defaultWorkspaceRoot)
    : "";
  if (defaultWorkspaceRoot && normalizedDefaultWorkspaceRoot) {
    const existingBoundProject = environmentProjects.find(
      (project) => normalizePath(project.workspaceRoot) === normalizedDefaultWorkspaceRoot,
    );
    if (existingBoundProject) {
      return {
        projectId: existingBoundProject.id,
        workspaceRoot: existingBoundProject.workspaceRoot,
        defaultModelSelection: existingBoundProject.defaultModelSelection,
      };
    }
    return ensureProjectForCwd(defaultWorkspaceRoot);
  }

  const fallbackProject =
    (defaultProjectId
      ? environmentProjects.find((project) => project.id === defaultProjectId)
      : undefined) ?? environmentProjects[0];
  if (!fallbackProject) {
    return null;
  }
  return {
    projectId: fallbackProject.id,
    workspaceRoot: fallbackProject.workspaceRoot,
    defaultModelSelection: fallbackProject.defaultModelSelection,
  };
}

function baseLabelForProvider(provider: ServerProvider): string {
  if (provider.displayName?.trim()) return provider.displayName.trim();
  return DRIVER_LABELS[provider.driver] ?? provider.instanceId;
}

function runtimeModeForProvider(provider: ServerProvider | undefined): RuntimeMode {
  const supported = provider?.supportedRuntimeModes;
  if (!supported || supported.length === 0) return DEFAULT_RUNTIME_MODE;
  for (const preferred of [
    "full-access",
    "auto",
    "auto-accept-edits",
    "approval-required",
  ] as const) {
    if (supported.includes(preferred)) return preferred;
  }
  return supported[0] ?? DEFAULT_RUNTIME_MODE;
}

function mapHostThreadStatus(thread: EnvironmentThreadShell): PluginHostThreadStatus {
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.blockedOnThreadWait === true ||
    thread.hasActionableProposedPlan ||
    thread.runtime?.status === "waiting" ||
    thread.latestRun?.status === "waiting"
  ) {
    return "blocked";
  }
  const runStatus = thread.latestRun?.status;
  if (
    thread.runtime?.status === "running" ||
    runStatus === "preparing" ||
    runStatus === "starting" ||
    runStatus === "running" ||
    runStatus === "queued"
  ) {
    return "working";
  }
  if (runStatus === "completed") return "done";
  return "idle";
}

function buildPluginHostWorkspaceSnapshot(
  providers: ReadonlyArray<ServerProvider>,
  projects: ReadonlyArray<EnvironmentProject>,
  editor: { readonly available: boolean; readonly label?: string | undefined },
  attachments?: PluginHostAttachmentCapabilities | undefined,
): PluginHostWorkspaceSnapshot {
  const visibleProviders = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.status !== "disabled" &&
      provider.driver !== "replay" &&
      provider.instanceId !== "devReplay",
  );
  const labelCounts = new Map<string, number>();
  for (const provider of visibleProviders) {
    const base = baseLabelForProvider(provider);
    labelCounts.set(base, (labelCounts.get(base) ?? 0) + 1);
  }

  const mappedProviders: PluginHostProvider[] = visibleProviders.map((provider) => {
    const base = baseLabelForProvider(provider);
    const badge = provider.badgeLabel?.trim();
    const name =
      (labelCounts.get(base) ?? 0) > 1 && badge && !base.includes(badge)
        ? `${base} (${badge})`
        : base;
    const activeModels = provider.models.filter((model) => !model.isLegacy);
    const sourceModels = activeModels.length > 0 ? activeModels : provider.models;
    const models: PluginHostModel[] = sourceModels.map((model) => {
      const descriptors = model.capabilities?.optionDescriptors ?? [];
      const options: PluginHostModelOption[] = [];
      for (const descriptor of descriptors) {
        if (descriptor.type === "select") {
          if (descriptor.options.length === 0) continue;
          const defaultChoice = descriptor.options.find((opt) => opt.isDefault);
          options.push({
            id: descriptor.id,
            label: descriptor.label,
            type: "select",
            options: descriptor.options.map((opt) => ({
              id: opt.id,
              label: opt.label,
              ...(opt.isDefault ? { isDefault: true } : {}),
            })),
            ...(descriptor.currentValue !== undefined
              ? { defaultValue: descriptor.currentValue }
              : defaultChoice
                ? { defaultValue: defaultChoice.id }
                : {}),
          });
        } else if (descriptor.type === "boolean") {
          options.push({
            id: descriptor.id,
            label: descriptor.label,
            type: "boolean",
            ...(descriptor.currentValue !== undefined
              ? { defaultValue: descriptor.currentValue }
              : {}),
          });
        }
      }
      return {
        slug: model.slug,
        name: model.name,
        ...(model.isDefault ? { isDefault: true } : {}),
        ...(options.length > 0 ? { options } : {}),
      };
    });
    const available =
      provider.installed &&
      (provider.availability ?? "available") === "available" &&
      provider.status !== "error" &&
      models.length > 0;
    return {
      id: provider.instanceId,
      driver: provider.driver,
      name,
      available,
      models,
    };
  });

  const mappedProjects: PluginHostProject[] = projects
    .filter((project) => !project.archivedAt && !project.isScratch)
    .map((project) => ({
      id: project.id,
      title: project.title,
      cwd: project.workspaceRoot,
    }));

  const defaultProject = mappedProjects[0];
  return {
    ...(defaultProject ? { defaultProjectId: defaultProject.id } : {}),
    projects: mappedProjects,
    providers: mappedProviders,
    editor: {
      available: editor.available,
      ...(editor.available && editor.label ? { label: editor.label } : {}),
    },
    ...(attachments ? { attachments } : {}),
  };
}

function isThreadSettled(thread: EnvironmentThreadShell): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt !== null)
  );
}

export function collectActivePluginRootThreadIds(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId,
): ReadonlyArray<ThreadId> {
  const result: ThreadId[] = [];
  for (const thread of threads) {
    if (thread.environmentId !== environmentId) continue;
    if (thread.archivedAt !== null || isThreadSettled(thread)) continue;
    if (thread.lineage?.parentThreadId) continue;
    result.push(thread.id);
  }
  return result;
}

export function buildPluginHostThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<PluginHostThread> {
  const activeRootIds = new Set<string>();
  for (const thread of threads) {
    if (thread.archivedAt !== null || isThreadSettled(thread)) continue;
    if (!thread.lineage?.parentThreadId) {
      activeRootIds.add(thread.id);
    }
  }

  const result: PluginHostThread[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;

    const parentThreadId = thread.lineage?.parentThreadId ?? undefined;
    const rootId = thread.lineage?.rootThreadId ?? parentThreadId ?? thread.id;
    const belongsToActiveRoot =
      Boolean(parentThreadId) &&
      (activeRootIds.has(rootId) ||
        (parentThreadId !== undefined && activeRootIds.has(parentThreadId)));

    // Delegated subagents auto-settle upon completion; keep them visible while their root thread is still active.
    if (isThreadSettled(thread) && !belongsToActiveRoot) continue;

    const relationshipToParent = thread.lineage?.relationshipToParent ?? undefined;
    const model = thread.modelSelection?.model?.trim() || undefined;

    result.push({
      threadId: thread.id,
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      title: thread.title,
      status: mapHostThreadStatus(thread),
      providerId: thread.providerInstanceId,
      ...(model ? { model } : {}),
      ...(thread.branch ? { branch: thread.branch } : {}),
      ...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {}),
      ...(parentThreadId ? { parentThreadId } : {}),
      ...(rootId !== thread.id || parentThreadId ? { rootThreadId: rootId } : {}),
      ...(relationshipToParent ? { relationshipToParent } : {}),
      ...(thread.createdAt ? { createdAt: thread.createdAt } : {}),
      ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}),
    });
  }
  return result;
}

function pickBestThreadForPluginDiff(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: {
    readonly environmentId: string;
    readonly threadId?: string | undefined;
    readonly worktreePath?: string | undefined;
  },
): EnvironmentThreadShell | null {
  const active = threads.filter(
    (thread) => thread.environmentId === options.environmentId && thread.archivedAt === null,
  );
  const targetWt = normalizePath(options.worktreePath);

  if (options.threadId) {
    const explicit = active.find((thread) => thread.id === options.threadId);
    if (explicit) {
      if (!targetWt || normalizePath(explicit.worktreePath) === targetWt) {
        return explicit;
      }
      const matchingChildren = active.filter(
        (thread) =>
          (thread.lineage?.parentThreadId === explicit.id ||
            thread.lineage?.rootThreadId === explicit.id) &&
          normalizePath(thread.worktreePath) === targetWt,
      );
      if (matchingChildren.length > 0) {
        return [...matchingChildren].toSorted((a, b) => {
          const ta = a.updatedAt ?? a.createdAt ?? "";
          const tb = b.updatedAt ?? b.createdAt ?? "";
          return tb.localeCompare(ta);
        })[0]!;
      }
    }
  }

  if (targetWt) {
    const byWorktree = active.filter((thread) => normalizePath(thread.worktreePath) === targetWt);
    if (byWorktree.length > 0) {
      return [...byWorktree].toSorted((a, b) => {
        const aTop = a.lineage?.parentThreadId ? 1 : 0;
        const bTop = b.lineage?.parentThreadId ? 1 : 0;
        if (aTop !== bTop) return aTop - bTop;
        const ta = a.updatedAt ?? a.createdAt ?? "";
        const tb = b.updatedAt ?? b.createdAt ?? "";
        return tb.localeCompare(ta);
      })[0]!;
    }
  }

  if (options.threadId) {
    return active.find((thread) => thread.id === options.threadId) ?? null;
  }
  return null;
}

interface HostBridgeActions {
  startThread: (
    req: PluginStartThreadRequest,
    options?: PluginStartThreadOptions,
  ) => Promise<PluginStartThreadResult>;
  sendThread: (
    req: PluginSendThreadRequest,
    options?: PluginSendThreadOptions,
  ) => Promise<PluginSendThreadResult>;
  focusThread: (threadId: string, environmentId?: string) => boolean;
  prepareWorktree: (req: PluginPrepareWorktreeRequest) => Promise<PluginPrepareWorktreeResult>;
  openDiff: (req: PluginOpenDiffRequest) => Promise<PluginOpenDiffResult>;
  openInEditor: (path: string) => Promise<PluginOpenInEditorResult>;
  navigateToPlugin: (pluginId: string, subpath?: string, search?: Record<string, string>) => void;
  navigateToTargetPlugin: (
    pluginId: string,
    subpath?: string,
    search?: Record<string, string>,
  ) => boolean;
  openPluginSettings: (pluginId: string, search?: Record<string, string>) => boolean;
  openMcpSettings: () => boolean;
  openPluginModal: (pluginId: string, subpath?: string, search?: Record<string, string>) => void;
  closePluginModal: () => void;
  openRightDrawer: (pluginId: string, subpath?: string, search?: Record<string, string>) => void;
  closeRightDrawer: () => void;
  toggleRightDrawer: (pluginId: string, subpath?: string, search?: Record<string, string>) => void;
  isRightDrawerOpen: (pluginId: string) => boolean;
  navigateToMainApp: () => void;
  readAuthBrowserCookies: (input: {
    readonly threadId: ThreadId;
    readonly url: string;
    readonly names: ReadonlyArray<string>;
  }) => Promise<Readonly<Record<string, string>>>;
}

const DEFAULT_WORKSPACE_SNAPSHOT: PluginHostWorkspaceSnapshot = {
  projects: [],
  providers: [],
  editor: { available: false },
};

const DEFAULT_HEADER_INSET: PluginHeaderInset = { left: 0, right: 0 };

const HOST_BRIDGE_NOT_READY_MESSAGE = msg("Host bridge is not ready.");

function canOpenPluginInModal(pluginId: string): boolean {
  const state = usePluginStore.getState();
  const plugin = state.plugins.find((item) => item.id === pluginId);
  const runtime = state.runtimeById[pluginId];
  if (!plugin?.enabled || runtime?.status !== "loaded" || !runtime.host) {
    return false;
  }
  return Boolean(runtime.registration?.mainView || runtime.registration?.rightDrawer);
}

export type CrossPluginNavigationTarget =
  | { readonly kind: "none" }
  | { readonly kind: "mainView"; readonly shouldCloseSharedDrawer: boolean }
  | { readonly kind: "rightDrawer" };

export function resolveCrossPluginNavigationTarget(
  state: Pick<
    PluginStoreState,
    | "plugins"
    | "runtimeById"
    | "layoutPreferencesById"
    | "rightDrawerOpen"
    | "activeRightDrawerPluginId"
  >,
  rawPluginId: string,
): CrossPluginNavigationTarget {
  const targetId = typeof rawPluginId === "string" ? rawPluginId.trim() : "";
  if (!targetId) return { kind: "none" };
  const plugin = state.plugins.find((item) => item.id === targetId);
  const runtime = state.runtimeById[targetId];
  if (!plugin?.enabled || runtime?.status !== "loaded" || !runtime.host) {
    return { kind: "none" };
  }
  const availableContainers = resolvePluginAvailableContainers(
    runtime.registration,
    plugin.manifest,
  );
  if (availableContainers.includes("mainView")) {
    const shouldCloseSharedDrawer =
      state.rightDrawerOpen &&
      state.activeRightDrawerPluginId === targetId &&
      (!runtime.registration?.rightDrawer || !runtime.registration?.mainView);
    return { kind: "mainView", shouldCloseSharedDrawer };
  }
  if (
    availableContainers.includes("rightDrawer") &&
    resolvePluginSlotVisibility(state.layoutPreferencesById[targetId], "rightDrawer")
  ) {
    return { kind: "rightDrawer" };
  }
  return { kind: "none" };
}

export function resolvePluginSettingsTarget(
  state: Pick<PluginStoreState, "plugins">,
  rawPluginId: string,
  search?: Record<string, string>,
): OpenWorkspaceSettingsInput | null {
  const targetId = typeof rawPluginId === "string" ? rawPluginId.trim() : "";
  if (!targetId) return null;
  const sanitizedSearch: Record<string, string> = {};
  if (search && typeof search === "object") {
    for (const [key, value] of Object.entries(search)) {
      if (typeof value === "string") {
        sanitizedSearch[key] = value;
      }
    }
  }
  const hasSearch = Object.keys(sanitizedSearch).length > 0;
  const plugin = state.plugins.find((item) => item.id === targetId);
  if (plugin?.enabled) {
    return {
      section: "plugin",
      pluginId: targetId,
      ...(hasSearch ? { search: sanitizedSearch } : {}),
    };
  }
  return {
    section: "manage",
    search: { ...sanitizedSearch, targetPluginId: targetId },
  };
}

export function buildPluginNavigateHref(
  pluginId: string,
  subpath?: string,
  search?: Record<string, string>,
): string {
  const params = new URLSearchParams();
  if (search) {
    for (const [key, value] of Object.entries(search)) {
      params.set(key, value);
    }
  }
  if (subpath) {
    params.set("subpath", subpath);
  }
  const query = params.toString();
  return `/plugins/${encodeURIComponent(pluginId)}${query ? `?${query}` : ""}`;
}

function buildNavPayload(
  subpath?: string,
  search?: Record<string, string>,
): { readonly subpath?: string | undefined; readonly search?: Record<string, string> } | undefined {
  if (subpath === undefined && search === undefined) return undefined;
  return {
    ...(subpath !== undefined ? { subpath } : {}),
    ...(search !== undefined ? { search } : {}),
  };
}

const DEFAULT_ACTIONS: HostBridgeActions = {
  startThread: async () => ({ ok: false, error: m(HOST_BRIDGE_NOT_READY_MESSAGE) }),
  sendThread: async () => ({ ok: false, error: m(HOST_BRIDGE_NOT_READY_MESSAGE) }),
  focusThread: () => false,
  prepareWorktree: async () => ({ ok: false, error: m(HOST_BRIDGE_NOT_READY_MESSAGE) }),
  openDiff: async () => ({ ok: false, error: m(HOST_BRIDGE_NOT_READY_MESSAGE) }),
  openInEditor: async () => ({ ok: false, error: m(HOST_BRIDGE_NOT_READY_MESSAGE) }),
  navigateToPlugin: () => {},
  navigateToTargetPlugin: () => false,
  openPluginSettings: (pluginId, search) => {
    const state = usePluginStore.getState();
    const target = resolvePluginSettingsTarget(state, pluginId, search);
    if (!target) return false;
    state.closePluginModal();
    state.closeRightDrawer();
    state.openWorkspaceSettings(target);
    return true;
  },
  openMcpSettings: () => false,
  openPluginModal: (pluginId, subpath, search) => {
    if (!canOpenPluginInModal(pluginId)) return;
    usePluginStore.getState().openPluginModal(pluginId, buildNavPayload(subpath, search));
  },
  closePluginModal: () => {
    usePluginStore.getState().closePluginModal();
  },
  openRightDrawer: (pluginId, subpath, search) => {
    usePluginStore.getState().openRightDrawer(pluginId, buildNavPayload(subpath, search));
  },
  closeRightDrawer: () => {
    usePluginStore.getState().closeRightDrawer();
  },
  toggleRightDrawer: (pluginId, subpath, search) => {
    usePluginStore.getState().toggleRightDrawer(pluginId, buildNavPayload(subpath, search));
  },
  isRightDrawerOpen: (pluginId) => {
    const state = usePluginStore.getState();
    return state.rightDrawerOpen && state.activeRightDrawerPluginId === pluginId;
  },
  navigateToMainApp: () => {},
  readAuthBrowserCookies: async () => {
    throw new Error("UNSUPPORTED_AUTH_COOKIE_READER");
  },
};

class PluginHostBridgeState {
  private threads: ReadonlyArray<PluginHostThread> = [];
  private threadsDigest = "[]";
  private readonly threadListeners = new Set<() => void>();

  private workspace: PluginHostWorkspaceSnapshot = DEFAULT_WORKSPACE_SNAPSHOT;
  private workspaceDigest = JSON.stringify(DEFAULT_WORKSPACE_SNAPSHOT);
  private readonly workspaceListeners = new Set<() => void>();

  private theme: "light" | "dark" =
    typeof window !== "undefined" ? getRenderedAppearance() : "light";
  private readonly themeListeners = new Set<() => void>();

  private headerInset: PluginHeaderInset = DEFAULT_HEADER_INSET;
  private headerInsetDigest = "0:0:";
  private readonly headerInsetListeners = new Set<() => void>();

  private availability: ReadonlyArray<PluginAvailabilityInfo> = [];
  private availabilityDigest = "[]";
  private readonly availabilityListeners = new Set<() => void>();

  private mcpServers: ReadonlyArray<PluginHostMcpServerSummary> = [];
  private mcpServersDigest = "[]";
  private readonly mcpServerListeners = new Set<() => void>();

  actions: HostBridgeActions = DEFAULT_ACTIONS;

  getThreads(): ReadonlyArray<PluginHostThread> {
    return this.threads;
  }

  setThreads(next: ReadonlyArray<PluginHostThread>): void {
    const digest = JSON.stringify(next);
    if (digest === this.threadsDigest) return;
    this.threads = next;
    this.threadsDigest = digest;
    for (const listener of this.threadListeners) listener();
  }

  subscribeThreads(listener: () => void): () => void {
    this.threadListeners.add(listener);
    return () => {
      this.threadListeners.delete(listener);
    };
  }

  getWorkspace(): PluginHostWorkspaceSnapshot {
    return this.workspace;
  }

  setWorkspace(next: PluginHostWorkspaceSnapshot): void {
    const digest = JSON.stringify(next);
    if (digest === this.workspaceDigest) return;
    this.workspace = next;
    this.workspaceDigest = digest;
    for (const listener of this.workspaceListeners) listener();
  }

  subscribeWorkspace(listener: () => void): () => void {
    this.workspaceListeners.add(listener);
    return () => {
      this.workspaceListeners.delete(listener);
    };
  }

  getTheme(): "light" | "dark" {
    return this.theme;
  }

  setTheme(next: "light" | "dark"): void {
    if (next === this.theme) return;
    this.theme = next;
    for (const listener of this.themeListeners) listener();
  }

  subscribeTheme(listener: () => void): () => void {
    this.themeListeners.add(listener);
    return () => {
      this.themeListeners.delete(listener);
    };
  }

  getHeaderInset(): PluginHeaderInset {
    return this.headerInset;
  }

  setHeaderInset(next: PluginHeaderInset): void {
    const digest = `${next.left}:${next.right}:${next.height ?? ""}`;
    if (digest === this.headerInsetDigest) return;
    this.headerInset = next;
    this.headerInsetDigest = digest;
    for (const listener of this.headerInsetListeners) listener();
  }

  subscribeHeaderInset(listener: () => void): () => void {
    this.headerInsetListeners.add(listener);
    return () => {
      this.headerInsetListeners.delete(listener);
    };
  }

  getAvailability(): ReadonlyArray<PluginAvailabilityInfo> {
    return this.availability;
  }

  setAvailability(next: ReadonlyArray<PluginAvailabilityInfo>): void {
    const digest = JSON.stringify(next);
    if (digest === this.availabilityDigest) return;
    this.availability = next;
    this.availabilityDigest = digest;
    for (const listener of Array.from(this.availabilityListeners)) {
      try {
        listener();
      } catch (error) {
        console.error("[ct-plugin] Availability subscriber failed:", error);
      }
    }
  }

  subscribeAvailability(listener: () => void): () => void {
    this.availabilityListeners.add(listener);
    return () => {
      this.availabilityListeners.delete(listener);
    };
  }

  getMcpServers(): ReadonlyArray<PluginHostMcpServerSummary> {
    return this.mcpServers;
  }

  setMcpServers(next: ReadonlyArray<PluginHostMcpServerSummary>): void {
    const digest = JSON.stringify(next);
    if (digest === this.mcpServersDigest) return;
    this.mcpServers = next;
    this.mcpServersDigest = digest;
    for (const listener of this.mcpServerListeners) listener();
  }

  subscribeMcpServers(listener: () => void): () => void {
    this.mcpServerListeners.add(listener);
    return () => {
      this.mcpServerListeners.delete(listener);
    };
  }
}

const pluginHostBridge = new PluginHostBridgeState();

export function syncPluginAvailabilitySnapshot(next: ReadonlyArray<PluginAvailabilityInfo>): void {
  pluginHostBridge.setAvailability(next);
}

export function syncPluginWorkspaceSnapshot(next: PluginHostWorkspaceSnapshot): void {
  pluginHostBridge.setWorkspace(next);
}

export function syncPluginMcpServersSnapshot(
  next: ReadonlyArray<PluginHostMcpServerSummary>,
): void {
  pluginHostBridge.setMcpServers(next);
}

/** Host-owned UI (e.g. workspace onboarding) reuses the same thread path as plugin `threads.start`. */
export function startHostThread(
  req: PluginStartThreadRequest,
  hooks?: {
    readonly startThread?: (
      req: PluginStartThreadRequest,
      options?: PluginStartThreadOptions,
    ) => Promise<PluginStartThreadResult>;
  },
): Promise<PluginStartThreadResult> {
  const startThreadAction = hooks?.startThread ?? pluginHostBridge.actions.startThread;
  return startThreadAction(req, { pluginId: "host" });
}

export function listHostProjectDirs(): ReadonlyArray<string> {
  return pluginHostBridge.getWorkspace().projects.map((project) => project.cwd);
}

export interface CreatePluginHostSdkHooks {
  readonly setNotification: (summary: PluginNotificationSummary | null) => void;
  readonly subscribeNavigate: (handler: (nav: PluginNavigationEvent) => void) => () => void;
  readonly showToast?: (input: PluginToastInput) => void;
  readonly resolveTargetPlugin?: (pluginId: string) => TargetPluginLookup;
  readonly navigateToTargetPlugin?: (
    pluginId: string,
    subpath?: string,
    search?: Record<string, string>,
  ) => boolean;
  readonly openPluginSettings?: (pluginId: string, search?: Record<string, string>) => boolean;
  readonly startThread?: (
    req: PluginStartThreadRequest,
    options?: PluginStartThreadOptions,
  ) => Promise<PluginStartThreadResult>;
  readonly sendThread?: (
    req: PluginSendThreadRequest,
    options?: PluginSendThreadOptions,
  ) => Promise<PluginSendThreadResult>;
  readonly canOpenAuthBrowser?: () => boolean;
  readonly readAuthBrowserCookies?: (input: {
    readonly threadId: ThreadId;
    readonly url: string;
    readonly names: ReadonlyArray<string>;
  }) => Promise<Readonly<Record<string, string>>>;
  readonly intercom?: PluginIntercomHub;
}

function defaultResolveTargetPlugin(targetId: string): TargetPluginLookup {
  const state = usePluginStore.getState();
  const plugin = state.plugins.find((item) => item.id === targetId);
  if (!plugin?.enabled) {
    return { state: "not_installed" };
  }
  const runtime = state.runtimeById[targetId];
  if (runtime?.status === "loaded" && runtime.host) {
    return { state: "loaded" };
  }
  if (runtime?.status === "error") {
    return {
      state: "error",
      error: runtime.error ?? plugin.manifestError ?? m(msg("Plugin failed to load.")),
    };
  }
  return { state: "not_installed" };
}

export function createPluginHostSdk(
  pluginId: string,
  hooks: CreatePluginHostSdkHooks,
): { readonly host: CtPluginHostSdk; readonly dispose: () => void } {
  const disposers = new Set<() => void>();
  const intercom = hooks.intercom ?? pluginIntercom;
  const resolveTarget = hooks.resolveTargetPlugin ?? defaultResolveTargetPlugin;

  const track = (unsubscribe: () => void): (() => void) => {
    disposers.add(unsubscribe);
    return () => {
      disposers.delete(unsubscribe);
      unsubscribe();
    };
  };

  const apiFetch = createPluginApiFetch(pluginId);

  let cachedBaseWorkspace: PluginHostWorkspaceSnapshot | null = null;
  let cachedBoundWorkspaceRoot: string | undefined;
  let cachedWorkspaceSnapshot: PluginHostWorkspaceSnapshot | null = null;

  const getWorkspaceSnapshot = (): PluginHostWorkspaceSnapshot => {
    const base = pluginHostBridge.getWorkspace();
    const boundWorkspaceRoot = getPluginBoundWorkspaceRoot(
      usePluginStore.getState().plugins,
      pluginId,
    );
    if (
      cachedWorkspaceSnapshot !== null &&
      cachedBaseWorkspace === base &&
      cachedBoundWorkspaceRoot === boundWorkspaceRoot
    ) {
      return cachedWorkspaceSnapshot;
    }
    cachedBaseWorkspace = base;
    cachedBoundWorkspaceRoot = boundWorkspaceRoot;
    cachedWorkspaceSnapshot = applyBoundWorkspaceToSnapshot(base, boundWorkspaceRoot);
    return cachedWorkspaceSnapshot;
  };

  const subscribeWorkspace = (listener: () => void): (() => void) => {
    let lastBoundWorkspaceRoot = getPluginBoundWorkspaceRoot(
      usePluginStore.getState().plugins,
      pluginId,
    );
    const unsubscribeBridge = pluginHostBridge.subscribeWorkspace(listener);
    const unsubscribeStore = usePluginStore.subscribe((state) => {
      const nextBoundWorkspaceRoot = getPluginBoundWorkspaceRoot(state.plugins, pluginId);
      if (nextBoundWorkspaceRoot !== lastBoundWorkspaceRoot) {
        lastBoundWorkspaceRoot = nextBoundWorkspaceRoot;
        listener();
      }
    });
    return track(() => {
      unsubscribeBridge();
      unsubscribeStore();
    });
  };

  const host: CtPluginHostSdk = {
    apiVersion: CT_PLUGIN_API_VERSION,
    hostInfo: {
      id: "t3-code",
      name: "T3 Code",
    },
    threads: {
      getSnapshot: () => pluginHostBridge.getThreads(),
      subscribe: (listener) => track(pluginHostBridge.subscribeThreads(listener)),
      start: (req) => {
        const boundWorkspaceRoot = getPluginBoundWorkspaceRoot(
          usePluginStore.getState().plugins,
          pluginId,
        );
        const startThreadAction = hooks.startThread ?? pluginHostBridge.actions.startThread;
        return startThreadAction(req, {
          pluginId,
          ...(boundWorkspaceRoot ? { defaultWorkspaceRoot: boundWorkspaceRoot } : {}),
        });
      },
      send: (req) => {
        const sendThreadAction = hooks.sendThread ?? pluginHostBridge.actions.sendThread;
        return sendThreadAction(req, { pluginId });
      },
      focus: (threadId, environmentId) =>
        pluginHostBridge.actions.focusThread(threadId, environmentId),
    },
    workspace: {
      getSnapshot: getWorkspaceSnapshot,
      subscribe: subscribeWorkspace,
      prepareWorktree: (req) => pluginHostBridge.actions.prepareWorktree(req),
      openDiff: (req) => pluginHostBridge.actions.openDiff(req),
      openInEditor: (path) => pluginHostBridge.actions.openInEditor(path),
    },
    ui: {
      getTheme: () => pluginHostBridge.getTheme(),
      subscribeTheme: (listener) => track(pluginHostBridge.subscribeTheme(listener)),
      getHeaderInset: () => pluginHostBridge.getHeaderInset(),
      subscribeHeaderInset: (listener) => track(pluginHostBridge.subscribeHeaderInset(listener)),
      setNotification: (summary) => hooks.setNotification(summary),
      navigateToPlugin: (subpath, search) =>
        pluginHostBridge.actions.navigateToPlugin(pluginId, subpath, search),
      openPluginModal: (subpath, search) =>
        pluginHostBridge.actions.openPluginModal(pluginId, subpath, search),
      closePluginModal: () => pluginHostBridge.actions.closePluginModal(),
      openRightDrawer: (subpath, search) =>
        pluginHostBridge.actions.openRightDrawer(pluginId, subpath, search),
      closeRightDrawer: () => pluginHostBridge.actions.closeRightDrawer(),
      toggleRightDrawer: (subpath, search) =>
        pluginHostBridge.actions.toggleRightDrawer(pluginId, subpath, search),
      isRightDrawerOpen: () => pluginHostBridge.actions.isRightDrawerOpen(pluginId),
      navigateToMainApp: () => pluginHostBridge.actions.navigateToMainApp(),
      toast: (input) => {
        if (hooks.showToast) {
          hooks.showToast(input);
          return;
        }
        toastManager.add({
          type: input.type ?? "info",
          title: input.title,
          ...(input.description ? { description: input.description } : {}),
        });
      },
      openAuthBrowser: (req) =>
        openPluginAuthBrowser(pluginId, req, {
          canOpenAuthBrowser: hooks.canOpenAuthBrowser,
          readAuthBrowserCookies: hooks.readAuthBrowserCookies,
        }),
      closeAuthBrowser: () => usePluginStore.getState().closeAuthBrowser({ pluginId }),
    },
    api: {
      fetch: apiFetch,
    },
    events: {
      onNavigate: (handler) => track(hooks.subscribeNavigate(handler)),
    },
    plugins: {
      isAvailable: (targetPluginId) => {
        const normalized = typeof targetPluginId === "string" ? targetPluginId.trim() : "";
        if (!normalized) return false;
        return pluginHostBridge.getAvailability().some((item) => item.id === normalized);
      },
      listAvailable: () => pluginHostBridge.getAvailability(),
      subscribeAvailability: (listener) => track(pluginHostBridge.subscribeAvailability(listener)),
      navigate: (targetPluginId, subpath, search) => {
        const nav = hooks.navigateToTargetPlugin ?? pluginHostBridge.actions.navigateToTargetPlugin;
        return nav(targetPluginId, subpath, search);
      },
      openSettings: (targetPluginId, search) => {
        const open = hooks.openPluginSettings ?? pluginHostBridge.actions.openPluginSettings;
        return open(targetPluginId, search);
      },
      invoke: (targetPluginId, serviceName, payload, options) =>
        intercom.invoke({
          fromPluginId: pluginId,
          targetPluginId,
          serviceName,
          payload,
          options,
          resolveTarget,
        }),
    },
    mcp: {
      listServers: () => pluginHostBridge.getMcpServers(),
      subscribe: (listener) => track(pluginHostBridge.subscribeMcpServers(listener)),
      openSettings: () => pluginHostBridge.actions.openMcpSettings(),
    },
    bus: {
      emit: (topic, payload) => intercom.emit(pluginId, topic, payload),
      on: (topic, handler) => track(intercom.subscribe(pluginId, topic, handler)),
    },
  };

  const dispose = () => {
    for (const unsubscribe of Array.from(disposers)) {
      disposers.delete(unsubscribe);
      try {
        unsubscribe();
      } catch {
        // Ignore listener teardown errors on plugin unload.
      }
    }
    intercom.unregisterPlugin(pluginId);
    hooks.setNotification(null);
  };

  return { host, dispose };
}

/**
 * Synchronizes CT Code's live reactive state and command handlers into the shared
 * `pluginHostBridge` while `PluginHostLayer` is mounted inside `_chat.tsx`.
 */
export function useSyncPluginHostBridge(options: {
  readonly enabled: boolean;
  readonly onOpenPluginModal?: (
    pluginId: string,
    subpath?: string,
    search?: Record<string, string>,
  ) => boolean;
  readonly onClosePluginModal?: () => void;
  readonly onOpenRightDrawer?: (
    pluginId: string,
    subpath?: string,
    search?: Record<string, string>,
  ) => void;
  readonly onCloseRightDrawer?: () => void;
  readonly onToggleRightDrawer?: (
    pluginId: string,
    subpath?: string,
    search?: Record<string, string>,
  ) => void;
}): void {
  const {
    enabled,
    onOpenPluginModal,
    onClosePluginModal,
    onOpenRightDrawer,
    onCloseRightDrawer,
    onToggleRightDrawer,
  } = options;
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigateToMainApp = useNavigateToMainApp();
  const { resolvedTheme } = useTheme();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const primaryServerConfig = useAtomValue(primaryServerConfigAtom);
  const providers = useAtomValue(primaryServerProvidersAtom);
  const availableEditors = primaryServerConfig?.availableEditors ?? [];
  const [preferredEditor] = usePreferredEditor(availableEditors);
  const openInPreferredEditor = useOpenInPreferredEditor(primaryEnvironmentId, availableEditors);
  const editorAvailable = availableEditors.length > 0 && preferredEditor !== null;
  const editorLabel = preferredEditor
    ? editorLabelForPlatform(preferredEditor, navigator.platform)
    : undefined;

  const allProjects = useProjects();
  const environmentProjects = allProjects.filter(
    (project) =>
      project.environmentId === primaryEnvironmentId && !project.archivedAt && !project.isScratch,
  );
  const allThreadShells = useAtomValue(
    enabled ? environmentThreadShells.threadShellsAtom : EMPTY_PLUGIN_THREAD_SHELLS_ATOM,
  );

  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const createThread = useOrchestrationCommand(createPluginThreadCommand, { reportFailure: false });
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const setThreadGroup = useOrchestrationCommand(threadEnvironment.setGroup, {
    reportFailure: false,
  });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const createWorktree = useAtomCommand(vcsEnvironment.createWorktree, { reportFailure: false });
  const readPreviewAuthCookies = useAtomCommand(previewEnvironment.readAuthCookies, {
    reportFailure: false,
  });

  const ensureProjectForCwd = useEffectEvent(
    async (
      cwd: string,
    ): Promise<{
      projectId: (typeof environmentProjects)[number]["id"];
      workspaceRoot: string;
      defaultModelSelection: ModelSelection | null;
    }> => {
      if (primaryEnvironmentId === null) {
        throw new Error(gt`No active T3 Code environment is connected.`);
      }
      const normalizedCwd = normalizePath(cwd);
      const active = environmentProjects.find(
        (project) => normalizePath(project.workspaceRoot) === normalizedCwd,
      );
      if (active) {
        return {
          projectId: active.id,
          workspaceRoot: active.workspaceRoot,
          defaultModelSelection: active.defaultModelSelection,
        };
      }
      const archivedProject = allProjects.find(
        (project) =>
          project.environmentId === primaryEnvironmentId &&
          normalizePath(project.workspaceRoot) === normalizedCwd,
      );
      if (archivedProject) {
        if (archivedProject.archivedAt !== null) {
          await updateProject({
            environmentId: primaryEnvironmentId,
            input: { projectId: archivedProject.id, archived: false },
          });
        }
        return {
          projectId: archivedProject.id,
          workspaceRoot: archivedProject.workspaceRoot,
          defaultModelSelection: archivedProject.defaultModelSelection,
        };
      }
      const projectId = newProjectId();
      const created = await createProject({
        environmentId: primaryEnvironmentId,
        input: {
          projectId,
          title: inferProjectTitleFromPath(cwd),
          workspaceRoot: cwd,
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      });
      if (created._tag === "Failure") {
        throw squashAtomCommandFailure(created);
      }
      await waitForProject({ environmentId: primaryEnvironmentId, projectId });
      return {
        projectId,
        workspaceRoot: cwd,
        defaultModelSelection: null,
      };
    },
  );

  const handleStartThread = useEffectEvent(
    async (
      req: PluginStartThreadRequest,
      startOptions?: PluginStartThreadOptions,
    ): Promise<PluginStartThreadResult> => {
      try {
        if (primaryEnvironmentId === null) {
          throw new Error(gt`No active T3 Code environment is connected.`);
        }
        const workspace = buildPluginHostWorkspaceSnapshot(providers, environmentProjects, {
          available: editorAvailable,
          ...(editorLabel ? { label: editorLabel } : {}),
        });
        const resolvedTarget = await resolveStartThreadTargetProject({
          req,
          defaultWorkspaceRoot: startOptions?.defaultWorkspaceRoot,
          environmentProjects,
          defaultProjectId: workspace.defaultProjectId,
          ensureProjectForCwd,
        });

        if (!resolvedTarget) {
          throw new Error(gt`No project is registered in T3 Code yet.`);
        }
        const {
          projectId: targetProjectId,
          workspaceRoot: targetWorkspaceRoot,
          defaultModelSelection: targetDefaultModelSelection,
        } = resolvedTarget;

        let modelSelection: ModelSelection | null = null;
        if (req.modelSelection) {
          modelSelection = {
            instanceId: ProviderInstanceId.make(req.modelSelection.providerId),
            model: req.modelSelection.modelSlug,
            ...(req.modelSelection.options?.length ? { options: req.modelSelection.options } : {}),
          };
        } else if (targetDefaultModelSelection) {
          modelSelection = targetDefaultModelSelection;
        } else {
          const fallbackProvider = workspace.providers.find(
            (provider) => provider.available && provider.models.length > 0,
          );
          const fallbackModel =
            fallbackProvider?.models.find((model) => model.isDefault) ??
            fallbackProvider?.models[0];
          if (fallbackProvider && fallbackModel) {
            modelSelection = {
              instanceId: ProviderInstanceId.make(fallbackProvider.id),
              model: fallbackModel.slug,
            };
          }
        }
        if (!modelSelection) {
          throw new Error(gt`No available provider or model is configured in T3 Code.`);
        }

        const matchedProvider = providers.find(
          (provider) => provider.instanceId === modelSelection.instanceId,
        );
        const runtimeMode = runtimeModeForProvider(matchedProvider);
        const interactionMode = req.interactionMode ?? "default";
        const threadId = newThreadId();
        const createdAt = new Date().toISOString();

        const attachmentCaps = resolvePluginAttachmentCapabilities(primaryServerConfig);
        const { attachments: uploadedAttachments, uploadedIds } =
          await uploadPluginThreadAttachments({
            environmentId: primaryEnvironmentId,
            attachments: req.attachments,
            maxFileBytes: attachmentCaps.maxFileBytes,
          });

        const result = await startTurn({
          environmentId: primaryEnvironmentId,
          input: {
            threadId,
            message: {
              messageId: buildPluginThreadMessageId(
                startOptions?.pluginId,
                req.skipPersonalContext,
              ),
              role: "user",
              text: req.prompt,
              attachments: [...uploadedAttachments],
            },
            modelSelection,
            runtimeMode,
            interactionMode,
            bootstrap: {
              createThread: {
                projectId: targetProjectId,
                title: req.title,
                modelSelection,
                runtimeMode,
                interactionMode,
                branch: req.prepareWorktree ? null : (req.branch ?? null),
                worktreePath: req.prepareWorktree ? null : (req.worktreePath ?? null),
                createdAt,
              },
              ...(req.prepareWorktree
                ? {
                    prepareWorktree: {
                      projectCwd: targetWorkspaceRoot,
                      baseBranch: req.prepareWorktree.baseBranch,
                      ...(req.prepareWorktree.branch ? { branch: req.prepareWorktree.branch } : {}),
                      startFromOrigin: req.prepareWorktree.startFromOrigin ?? true,
                      requireWorktree: true,
                    },
                    runSetupScript: true,
                  }
                : {}),
            },
            createdAt,
          },
        });
        if (result._tag === "Failure") {
          cleanupPendingPluginAttachments(primaryEnvironmentId, uploadedIds);
          throw squashAtomCommandFailure(result);
        }

        const resolvedGroup = req.group?.trim()
          ? resolveNativeThreadGroup(req.group.trim(), allThreadShells)
          : null;
        if (resolvedGroup !== null) {
          void setThreadGroup({
            environmentId: primaryEnvironmentId,
            input: {
              threadId,
              group: resolvedGroup,
              expectedGroup: null,
            },
          });
        }

        if (req.focus === true) {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(primaryEnvironmentId, threadId)),
          });
        }
        return { ok: true, threadId, environmentId: primaryEnvironmentId };
      } catch (error) {
        return { ok: false, error: thrownErrorMessage(error, m) ?? String(error) };
      }
    },
  );

  const handleSendThread = useEffectEvent(
    async (
      req: PluginSendThreadRequest,
      sendOptions?: PluginSendThreadOptions,
    ): Promise<PluginSendThreadResult> => {
      try {
        const envId = req.environmentId
          ? EnvironmentId.make(req.environmentId)
          : primaryEnvironmentId;
        if (envId === null) {
          throw new Error(gt`No active T3 Code environment is connected.`);
        }
        const threadId = ThreadId.make(req.threadId);
        const existing = allThreadShells.find(
          (thread) => thread.id === threadId && thread.environmentId === envId,
        );
        if (!existing) {
          throw new Error(gt`Target thread was not found.`);
        }
        const createdAt = new Date().toISOString();
        const targetServerConfig =
          appAtomRegistry.get(environmentServerConfigsAtom).get(envId) ?? primaryServerConfig;
        const attachmentCaps = resolvePluginAttachmentCapabilities(targetServerConfig);
        const { attachments: uploadedAttachments, uploadedIds } =
          await uploadPluginThreadAttachments({
            environmentId: envId,
            attachments: req.attachments,
            maxFileBytes: attachmentCaps.maxFileBytes,
          });
        const result = await startTurn({
          environmentId: envId,
          input: {
            threadId,
            message: {
              messageId: buildPluginThreadMessageId(sendOptions?.pluginId, req.skipPersonalContext),
              role: "user",
              text: req.prompt,
              attachments: [...uploadedAttachments],
            },
            modelSelection: existing.modelSelection,
            runtimeMode: existing.runtimeMode,
            interactionMode: existing.interactionMode,
            createdAt,
          },
        });
        if (result._tag === "Failure") {
          cleanupPendingPluginAttachments(envId, uploadedIds);
          throw squashAtomCommandFailure(result);
        }
        const nextTitle = req.title?.trim();
        if (nextTitle && nextTitle !== existing.title) {
          void updateThreadMetadata({
            environmentId: envId,
            input: { threadId, title: nextTitle },
          });
        }
        if (req.focus === true) {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(envId, threadId)),
          });
        }
        return { ok: true, threadId, environmentId: envId };
      } catch (error) {
        return { ok: false, error: thrownErrorMessage(error, m) ?? String(error) };
      }
    },
  );

  const handleFocusThread = useEffectEvent((threadId: string, environmentId?: string): boolean => {
    const envId = environmentId ? EnvironmentId.make(environmentId) : primaryEnvironmentId;
    if (envId === null) return false;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(envId, ThreadId.make(threadId))),
    });
    return true;
  });

  const handlePrepareWorktree = useEffectEvent(
    async (req: PluginPrepareWorktreeRequest): Promise<PluginPrepareWorktreeResult> => {
      try {
        if (primaryEnvironmentId === null) {
          throw new Error(gt`No active T3 Code environment is connected.`);
        }
        const ensured = await ensureProjectForCwd(req.cwd);
        if (req.existingWorktreePath) {
          return {
            ok: true,
            projectId: ensured.projectId,
            worktreePath: req.existingWorktreePath,
            branch: req.branch ?? "",
          };
        }
        if (!req.baseBranch) {
          throw new Error(gt`Base branch is required to create a worktree.`);
        }
        const rawBase = req.baseBranch.trim();
        const preferOrigin = !rawBase.startsWith("origin/") && !rawBase.startsWith("refs/");
        const attemptCreate = (refName: string, baseRefName: string) =>
          createWorktree({
            environmentId: primaryEnvironmentId,
            input: {
              cwd: ensured.workspaceRoot,
              refName,
              ...(req.branch ? { newRefName: req.branch } : {}),
              baseRefName,
              path: null,
            },
          });

        let created = preferOrigin
          ? await attemptCreate(`origin/${rawBase}`, `refs/remotes/origin/${rawBase}`)
          : await attemptCreate(rawBase, rawBase);
        if (created._tag === "Failure" && preferOrigin) {
          const initialError = thrownErrorMessage(squashAtomCommandFailure(created), m) ?? "";
          if (initialError.includes("ref_not_found")) {
            created = await attemptCreate(rawBase, rawBase);
          }
        }
        if (created._tag === "Failure") {
          throw squashAtomCommandFailure(created);
        }
        return {
          ok: true,
          projectId: ensured.projectId,
          worktreePath: created.value.worktree.path,
          branch: created.value.worktree.refName,
        };
      } catch (error) {
        return { ok: false, error: thrownErrorMessage(error, m) ?? String(error) };
      }
    },
  );

  const handleOpenDiff = useEffectEvent(
    async (req: PluginOpenDiffRequest): Promise<PluginOpenDiffResult> => {
      try {
        const envId = req.environmentId
          ? EnvironmentId.make(req.environmentId)
          : primaryEnvironmentId;
        if (envId === null) {
          throw new Error(gt`No active T3 Code environment is connected.`);
        }

        const matched = pickBestThreadForPluginDiff(allThreadShells, {
          environmentId: envId,
          threadId: req.threadId,
          worktreePath: req.worktreePath,
        });

        let targetThreadId: ThreadId;
        if (matched) {
          targetThreadId = matched.id;
        } else if (req.worktreePath) {
          const workspace = buildPluginHostWorkspaceSnapshot(providers, environmentProjects, {
            available: editorAvailable,
            ...(editorLabel ? { label: editorLabel } : {}),
          });
          const ensured = await ensureProjectForCwd(req.cwd ?? req.worktreePath);
          let modelSelection: ModelSelection | null = ensured.defaultModelSelection;
          if (!modelSelection) {
            const fallbackProvider = workspace.providers.find(
              (provider) => provider.available && provider.models.length > 0,
            );
            const fallbackModel =
              fallbackProvider?.models.find((model) => model.isDefault) ??
              fallbackProvider?.models[0];
            if (fallbackProvider && fallbackModel) {
              modelSelection = {
                instanceId: ProviderInstanceId.make(fallbackProvider.id),
                model: fallbackModel.slug,
              };
            }
          }
          if (!modelSelection) {
            throw new Error(gt`No available provider or model is configured in T3 Code.`);
          }
          const matchedProvider = providers.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          );
          const runtimeMode = runtimeModeForProvider(matchedProvider);
          const threadId = newThreadId();
          const created = await createThread({
            environmentId: envId,
            input: {
              threadId,
              projectId: ensured.projectId,
              title: req.title ?? inferProjectTitleFromPath(req.worktreePath),
              modelSelection,
              runtimeMode,
              interactionMode: "default",
              branch: req.branch ?? null,
              worktreePath: req.worktreePath,
            },
          });
          if (created._tag === "Failure") {
            throw squashAtomCommandFailure(created);
          }
          targetThreadId = threadId;
        } else {
          throw new Error(gt`Target thread was not found.`);
        }

        const threadRef = scopeThreadRef(envId, targetThreadId);
        if (req.commit) {
          useDiffPanelStore.getState().selectCommit(threadRef, req.commit, null);
        } else if (req.scope) {
          useDiffPanelStore.getState().selectGitScope(threadRef, req.scope);
        }
        useRightPanelStore.getState().open(threadRef, "diff");
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        });
        return { ok: true, threadId: targetThreadId, environmentId: envId };
      } catch (error) {
        return { ok: false, error: thrownErrorMessage(error, m) ?? String(error) };
      }
    },
  );

  const handleOpenInEditor = useEffectEvent(
    async (path: string): Promise<PluginOpenInEditorResult> => {
      try {
        const result = await openInPreferredEditor(path);
        if (result._tag === "Failure") {
          throw squashAtomCommandFailure(result);
        }
        return {
          ok: true,
          editor: editorLabelForPlatform(result.value, navigator.platform),
        };
      } catch (error) {
        return { ok: false, error: thrownErrorMessage(error, m) ?? String(error) };
      }
    },
  );

  const handleNavigateToPlugin = useEffectEvent(
    (pluginId: string, subpath?: string, search?: Record<string, string>) => {
      onClosePluginModal?.();
      usePluginStore.getState().closeWorkspaceSettings();
      const href = buildPluginNavigateHref(pluginId, subpath, search);
      void navigate({ href });
    },
  );

  const handleOpenPluginModal = useEffectEvent(
    (pluginId: string, subpath?: string, search?: Record<string, string>) => {
      if (onOpenPluginModal) {
        onOpenPluginModal(pluginId, subpath, search);
        return;
      }
      if (canOpenPluginInModal(pluginId)) {
        usePluginStore.getState().openPluginModal(pluginId, buildNavPayload(subpath, search));
      }
    },
  );

  const handleClosePluginModal = useEffectEvent(() => {
    if (onClosePluginModal) {
      onClosePluginModal();
      return;
    }
    usePluginStore.getState().closePluginModal();
  });

  const handleOpenRightDrawer = useEffectEvent(
    (pluginId: string, subpath?: string, search?: Record<string, string>) => {
      if (onOpenRightDrawer) {
        onOpenRightDrawer(pluginId, subpath, search);
        return;
      }
      usePluginStore.getState().openRightDrawer(pluginId, buildNavPayload(subpath, search));
    },
  );

  const handleCloseRightDrawer = useEffectEvent(() => {
    if (onCloseRightDrawer) {
      onCloseRightDrawer();
      return;
    }
    usePluginStore.getState().closeRightDrawer();
  });

  const handleNavigateToTargetPlugin = useEffectEvent(
    (pluginId: string, subpath?: string, search?: Record<string, string>): boolean => {
      const targetId = typeof pluginId === "string" ? pluginId.trim() : "";
      if (!targetId) return false;
      const storeState = usePluginStore.getState();
      const resolved = resolveCrossPluginNavigationTarget(storeState, targetId);
      if (resolved.kind === "none") return false;
      if (resolved.kind === "mainView") {
        if (resolved.shouldCloseSharedDrawer) {
          handleCloseRightDrawer();
        }
        handleNavigateToPlugin(targetId, subpath, search);
        return true;
      }
      onClosePluginModal?.();
      storeState.closeWorkspaceSettings();
      handleOpenRightDrawer(targetId, subpath, search);
      return true;
    },
  );

  const handleOpenPluginSettings = useEffectEvent(
    (targetPluginId: string, search?: Record<string, string>): boolean => {
      const storeState = usePluginStore.getState();
      const target = resolvePluginSettingsTarget(storeState, targetPluginId, search);
      if (!target) return false;
      handleClosePluginModal();
      handleCloseRightDrawer();
      storeState.openWorkspaceSettings(target);
      if (pathname !== "/plugins" && !pathname.startsWith("/plugins/")) {
        void navigate({ to: "/plugins" });
      }
      return true;
    },
  );

  const handleOpenMcpSettings = useEffectEvent((): boolean => {
    handleClosePluginModal();
    handleCloseRightDrawer();
    usePluginStore.getState().closeWorkspaceSettings();
    void navigate({ to: "/settings/tools", hash: "mcp-servers" });
    return true;
  });

  const handleToggleRightDrawer = useEffectEvent(
    (pluginId: string, subpath?: string, search?: Record<string, string>) => {
      if (onToggleRightDrawer) {
        onToggleRightDrawer(pluginId, subpath, search);
        return;
      }
      usePluginStore.getState().toggleRightDrawer(pluginId, buildNavPayload(subpath, search));
    },
  );

  const handleIsRightDrawerOpen = useEffectEvent((pluginId: string): boolean => {
    const state = usePluginStore.getState();
    return state.rightDrawerOpen && state.activeRightDrawerPluginId === pluginId;
  });

  const handleNavigateToMainApp = useEffectEvent(() => {
    handleClosePluginModal();
    void navigateToMainApp();
  });

  const handleReadAuthBrowserCookies = useEffectEvent(
    async (input: {
      readonly threadId: ThreadId;
      readonly url: string;
      readonly names: ReadonlyArray<string>;
    }): Promise<Readonly<Record<string, string>>> => {
      if (primaryEnvironmentId === null) {
        throw new Error("UNSUPPORTED_AUTH_COOKIE_READER");
      }
      const result = await readPreviewAuthCookies({
        environmentId: primaryEnvironmentId,
        input: {
          threadId: input.threadId,
          url: input.url,
          names: [...input.names],
        },
      });
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
      return result.value.cookies;
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds live React router/command handlers onto the plugin host bridge singleton
  useEffect(() => {
    pluginHostBridge.actions = {
      startThread: handleStartThread,
      sendThread: handleSendThread,
      focusThread: (threadId, environmentId) => {
        handleClosePluginModal();
        return handleFocusThread(threadId, environmentId);
      },
      prepareWorktree: handlePrepareWorktree,
      openDiff: handleOpenDiff,
      openInEditor: handleOpenInEditor,
      navigateToPlugin: handleNavigateToPlugin,
      navigateToTargetPlugin: handleNavigateToTargetPlugin,
      openPluginSettings: handleOpenPluginSettings,
      openMcpSettings: handleOpenMcpSettings,
      openPluginModal: handleOpenPluginModal,
      closePluginModal: handleClosePluginModal,
      openRightDrawer: handleOpenRightDrawer,
      closeRightDrawer: handleCloseRightDrawer,
      toggleRightDrawer: handleToggleRightDrawer,
      isRightDrawerOpen: handleIsRightDrawerOpen,
      navigateToMainApp: handleNavigateToMainApp,
      readAuthBrowserCookies: handleReadAuthBrowserCookies,
    };
    return () => {
      pluginHostBridge.actions = DEFAULT_ACTIONS;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes live workspace catalog snapshot to subscribed plugins
  useEffect(() => {
    if (!enabled) return;
    const activeEnvProjects = allProjects.filter(
      (project) =>
        project.environmentId === primaryEnvironmentId && !project.archivedAt && !project.isScratch,
    );
    syncPluginWorkspaceSnapshot(
      buildPluginHostWorkspaceSnapshot(
        providers,
        activeEnvProjects,
        {
          available: editorAvailable,
          ...(editorLabel ? { label: editorLabel } : {}),
        },
        resolvePluginAttachmentCapabilities(primaryServerConfig),
      ),
    );
  }, [
    enabled,
    providers,
    allProjects,
    primaryEnvironmentId,
    primaryServerConfig,
    editorAvailable,
    editorLabel,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes credential-free global MCP server summaries to subscribed plugins
  useEffect(() => {
    if (!enabled) return;
    const rawServers = primaryServerConfig?.settings?.mcpServers ?? {};
    const summaries: Array<PluginHostMcpServerSummary> = Object.entries(rawServers)
      .map(([name, cfg]) => {
        const transport = cfg?.transport;
        const transportType: PluginHostMcpServerSummary["transportType"] =
          transport?.type === "http" ? "http" : transport?.type === "stdio" ? "stdio" : "other";
        const url =
          transport?.type === "http" && typeof transport.url === "string"
            ? transport.url
            : undefined;
        return {
          name,
          enabled: cfg?.enabled !== false,
          transportType,
          ...(url ? { url } : {}),
        };
      })
      .toSorted((a, b) => a.name.localeCompare(b.name));
    syncPluginMcpServersSnapshot(summaries);
  }, [enabled, primaryServerConfig]);

  const mountedFamiliesRef = useRef<Map<string, () => void>>(new Map());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts thread families for active root threads so omitIdleSubagents shells still expose completed subagents to plugins
  useEffect(() => {
    const mounted = mountedFamiliesRef.current;
    if (!enabled || !primaryEnvironmentId) {
      for (const release of mounted.values()) release();
      mounted.clear();
      return;
    }

    const activeRootIds = collectActivePluginRootThreadIds(allThreadShells, primaryEnvironmentId);
    const activeKeys = new Set<string>();
    for (const threadId of activeRootIds) {
      const key = `${primaryEnvironmentId}:${threadId}`;
      activeKeys.add(key);
      if (!mounted.has(key)) {
        mounted.set(key, threadFamilies.mount(appAtomRegistry, primaryEnvironmentId, threadId));
      }
    }
    for (const [key, release] of mounted) {
      if (!activeKeys.has(key)) {
        release();
        mounted.delete(key);
      }
    }
  }, [enabled, allThreadShells, primaryEnvironmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases mounted thread families when the plugin bridge unmounts
  useEffect(() => {
    const mounted = mountedFamiliesRef.current;
    return () => {
      for (const release of mounted.values()) release();
      mounted.clear();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes active thread summaries to subscribed plugins
  useEffect(() => {
    if (!enabled) return;
    pluginHostBridge.setThreads(
      buildPluginHostThreads(
        allThreadShells.filter((thread) => thread.environmentId === primaryEnvironmentId),
      ),
    );
  }, [enabled, allThreadShells, primaryEnvironmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes theme appearance updates to subscribed plugins
  useEffect(() => {
    pluginHostBridge.setTheme(resolvedTheme);
  }, [resolvedTheme]);

  // CtPluginsTopBar owns the host titlebar safe-area insets, so workspace main views always receive zero inset.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- guarantees zero header inset for workspace-hosted plugins
  useEffect(() => {
    pluginHostBridge.setHeaderInset(DEFAULT_HEADER_INSET);
  }, []);
}
