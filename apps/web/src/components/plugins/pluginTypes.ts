// oxlint-disable-next-line eslint/no-restricted-imports -- plugin runtime exposes full lucide-react icon namespace to externalized plugins per spec 4.1
import type * as LucideIcons from "lucide-react";
import type * as React from "react";
import type { ComponentType } from "react";
import type * as ReactDOM from "react-dom";
import type * as jsxRuntime from "react/jsx-runtime";

import type { CtPluginUiKit } from "./pluginUiKit";

export type { CtPluginUiKit };

export const CT_PLUGIN_API_VERSION = 1 as const;

export type CtPluginPermission =
  | "threads"
  | "workspace"
  | "backend"
  | "network"
  | "mcp"
  | "host-callback";

export type CtPluginSlotName =
  | "tab"
  | "mainView"
  | "search"
  | "settings"
  | "threadPanel"
  | "threadBanner"
  | "commands"
  | "rightDrawer"
  | "headerAction"
  | "sidebarFooter"
  | "sidebarUtility"
  | "composerAction";

export type PluginViewContainer = "mainView" | "rightDrawer" | "modal";

export type PluginPreferredContainer = "auto" | PluginViewContainer;

export type PluginVisibilitySlot =
  | "headerAction"
  | "sidebarFooter"
  | "sidebarUtility"
  | "composerAction"
  | "rightDrawer"
  | "threadPanel"
  | "threadBanner";

export interface PluginUserLayoutPreferences {
  readonly preferredContainer?: PluginPreferredContainer | undefined;
  readonly visibility?: Partial<Record<PluginVisibilitySlot, boolean>> | undefined;
}

export type PluginNotificationTone = "neutral" | "info" | "warning" | "danger";

export interface PluginNotificationSummary {
  readonly count?: number | undefined;
  readonly dot?: boolean | undefined;
  readonly tone?: PluginNotificationTone | undefined;
  readonly summary?: string | undefined;
  readonly includeInTotal?: boolean | undefined;
}

export type PluginTabBadgeStyle = "count" | "dot" | "custom";

export type PluginTabRuntimeStatus = "idle" | "loading" | "ready" | "error";

export interface CtPluginTabConfig {
  readonly label: string;
  readonly icon?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly defaultOrder?: number | undefined;
}

export interface CtPluginSidebarUtilityConfig {
  readonly label?: string | undefined;
  readonly icon?: string | undefined;
  readonly defaultOrder?: number | undefined;
}

export type CtPluginBackendActivation = "startup" | "lazy";

export interface CtPluginMcpToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly readOnly?: boolean | undefined;
  readonly destructive?: boolean | undefined;
}

export interface CtPluginMcpConfig {
  readonly callPath: string;
  readonly hint?: string | undefined;
  readonly tools: ReadonlyArray<CtPluginMcpToolDeclaration>;
}

export interface CtPluginCapabilityDeclaration {
  readonly apiVersion: 1;
  readonly basePath?: string | undefined;
}

export type CtPluginInboxCapability = CtPluginCapabilityDeclaration;
export type CtPluginOpsCapability = CtPluginCapabilityDeclaration;
export type CtPluginPersonalCapability = CtPluginCapabilityDeclaration;

export interface CtPluginCapabilities {
  readonly inbox?: CtPluginInboxCapability | undefined;
  readonly ops?: CtPluginOpsCapability | undefined;
  readonly personal?: CtPluginPersonalCapability | undefined;
  readonly lab?: CtPluginCapabilityDeclaration | undefined;
  readonly [capability: string]: CtPluginCapabilityDeclaration | undefined;
}

export interface CtPluginTurnContextConfig {
  readonly path: string;
  readonly timeoutMs?: number | undefined;
}

export interface CtPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string | undefined;
  readonly icon?: string | undefined;
  readonly apiVersion: number;
  readonly ui?:
    | {
        readonly entry: string;
        readonly css?: string | undefined;
      }
    | undefined;
  readonly backend?:
    | {
        readonly activation?: CtPluginBackendActivation | undefined;
        readonly command: ReadonlyArray<string>;
        readonly healthcheck?: string | undefined;
        readonly cwd?: string | undefined;
      }
    | undefined;
  readonly build?:
    | {
        readonly command?: ReadonlyArray<string> | undefined;
      }
    | undefined;
  readonly permissions?: ReadonlyArray<CtPluginPermission> | undefined;
  readonly contributes?:
    | {
        readonly tab?: CtPluginTabConfig | undefined;
        readonly rightDrawer?:
          | {
              readonly label?: string | undefined;
              readonly icon?: string | undefined;
              readonly defaultWidth?: number | undefined;
              readonly shortcut?: string | undefined;
            }
          | undefined;
        readonly sidebarUtility?: CtPluginSidebarUtilityConfig | undefined;
        readonly slots?: ReadonlyArray<CtPluginSlotName> | undefined;
        readonly supportedContainers?: ReadonlyArray<PluginViewContainer> | undefined;
        readonly turnContext?: CtPluginTurnContextConfig | undefined;
      }
    | undefined;
  readonly capabilities?: CtPluginCapabilities | undefined;
  readonly mcp?: CtPluginMcpConfig | undefined;
  readonly workspaceBinding?: CtPluginWorkspaceBindingDeclaration | false | undefined;
}

export interface CtPluginWorkspaceBindingDeclaration {
  readonly required?: boolean | undefined;
  readonly label?: string | undefined;
  readonly repo?: ReadonlyArray<string> | undefined;
  readonly markers?: ReadonlyArray<string> | undefined;
  readonly onboarding?: string | undefined;
  readonly cloneDefaultDir?: string | undefined;
}

export type PluginWorkspaceBindingStatus = "bound" | "unbound" | "invalid";

/** Host-resolved binding state; `root` is exposed to the backend as `CT_PLUGIN_WORKSPACE_ROOT`. */
export interface PluginWorkspaceBindingView {
  readonly declared: true;
  readonly required: boolean;
  readonly label: string;
  readonly scope: "collection" | "plugin";
  readonly scopeKey: string;
  readonly status: PluginWorkspaceBindingStatus;
  readonly root: string | null;
  readonly matchedRemote: string | null;
  readonly bindingSource: "auto" | "manual" | "clone" | null;
  readonly invalidReason: string | null;
  readonly repos: ReadonlyArray<string>;
  readonly markers: ReadonlyArray<string>;
  readonly onboarding: string | null;
  readonly onboardingAvailable: boolean;
  readonly suggestedCloneUrl: string | null;
  readonly suggestedCloneDir: string | null;
  readonly affectedPluginIds: ReadonlyArray<string>;
}

export interface PluginWorkspaceCandidate {
  readonly root: string;
  readonly matchedRemote: string | null;
  readonly rank: "exact" | "name" | "markers";
  readonly origin: "install" | "binding" | "project" | "scan";
}

export interface PluginWorkspaceDetectResponse {
  readonly plugin: PluginRecordView;
  readonly candidates: ReadonlyArray<PluginWorkspaceCandidate>;
  readonly autoBound: boolean;
}

export interface PluginWorkspaceClonePreview {
  readonly url: string;
  readonly targetDir: string;
  readonly command: ReadonlyArray<string>;
  readonly targetExists: boolean;
}

export interface PluginWorkspaceCloneResponse {
  readonly plugin: PluginRecordView;
  readonly root: string;
}

export type PluginRecordSource =
  | {
      readonly kind: "git";
      readonly url: string;
      readonly ref?: string | undefined;
      readonly commit?: string | undefined;
      readonly subpath?: string | undefined;
      readonly repoKey?: string | undefined;
    }
  | {
      readonly kind: "local";
      readonly path: string;
      readonly subpath?: string | undefined;
    };

export type PluginBackendStatus = "none" | "stopped" | "starting" | "running" | "error";

export interface PluginRecordView {
  readonly id: string;
  readonly source: PluginRecordSource;
  readonly rootDir: string;
  readonly enabled: boolean;
  readonly installedAt: string;
  readonly updatedAt: string;
  readonly reloadNonce: number;
  readonly manifest: CtPluginManifest | null;
  readonly manifestError: string | null;
  readonly uiReady: boolean;
  readonly backend: {
    readonly configured: boolean;
    readonly activation: CtPluginBackendActivation | null;
    readonly status: PluginBackendStatus;
    readonly error: string | null;
    readonly startedAt: string | null;
  };
  /** Absent when the connected server predates workspace bindings. */
  readonly workspaceBinding?: PluginWorkspaceBindingView | null | undefined;
}

export interface PluginListResponse {
  readonly apiVersion: 1;
  readonly plugins: ReadonlyArray<PluginRecordView>;
}

export type PluginInstallRequest =
  | {
      readonly source: "git";
      readonly url: string;
      readonly ref?: string | undefined;
      readonly subpath?: string | undefined;
      readonly subpaths?: ReadonlyArray<string> | undefined;
      readonly runBuild?: boolean | undefined;
    }
  | {
      readonly source: "local";
      readonly path: string;
      readonly subpath?: string | undefined;
      readonly subpaths?: ReadonlyArray<string> | undefined;
      readonly runBuild?: boolean | undefined;
    };

export type PluginInspectRequest =
  | {
      readonly source: "git";
      readonly url: string;
      readonly ref?: string | undefined;
    }
  | {
      readonly source: "local";
      readonly path: string;
    };

export interface PluginInspectItem {
  readonly id: string;
  readonly path: string;
  readonly manifest: CtPluginManifest | null;
  readonly manifestError: string | null;
  readonly installed: boolean;
}

export type PluginInspectResult =
  | {
      readonly kind: "single";
      readonly source: "git" | "local";
      readonly name: string;
      readonly description?: string | undefined;
      readonly plugin: PluginInspectItem;
    }
  | {
      readonly kind: "collection";
      readonly source: "git" | "local";
      readonly name: string;
      readonly description?: string | undefined;
      readonly hasSetupCommand: boolean;
      readonly plugins: ReadonlyArray<PluginInspectItem>;
    };

export interface PluginSingleResponse {
  readonly plugin: PluginRecordView;
}

export interface PluginInstallResponse {
  readonly plugin: PluginRecordView;
  readonly plugins?: ReadonlyArray<PluginRecordView> | undefined;
}

export interface PluginUpdateResponse {
  readonly plugin: PluginRecordView;
  readonly updated: boolean;
  readonly commit?: string | undefined;
}

export interface PluginUninstallResponse {
  readonly uninstalled: string;
}

export interface PluginHostModelOptionChoice {
  readonly id: string;
  readonly label: string;
  readonly isDefault?: boolean | undefined;
}

export type PluginHostModelOption =
  | {
      readonly id: string;
      readonly label: string;
      readonly type: "select";
      readonly options: ReadonlyArray<PluginHostModelOptionChoice>;
      readonly defaultValue?: string | undefined;
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly type: "boolean";
      readonly defaultValue?: boolean | undefined;
    };

export interface PluginHostModel {
  readonly slug: string;
  readonly name: string;
  readonly isDefault?: boolean | undefined;
  readonly options?: ReadonlyArray<PluginHostModelOption> | undefined;
}

export interface PluginHostProvider {
  readonly id: string;
  readonly driver: string;
  readonly name: string;
  readonly available: boolean;
  readonly models: ReadonlyArray<PluginHostModel>;
}

export interface PluginHostProject {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
}

export type PluginHostThreadStatus = "working" | "blocked" | "done" | "idle";

export interface PluginHostThread {
  readonly threadId: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: PluginHostThreadStatus;
  readonly providerId: string;
  readonly model?: string | undefined;
  readonly branch?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly parentThreadId?: string | undefined;
  readonly rootThreadId?: string | undefined;
  readonly relationshipToParent?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface PluginHostAttachmentCapabilities {
  readonly images: boolean;
  readonly files: boolean;
  readonly maxImageBytes?: number | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly maxAttachments?: number | undefined;
}

export interface PluginHostWorkspaceSnapshot {
  readonly defaultProjectId?: string | undefined;
  readonly boundWorkspaceRoot?: string | undefined;
  readonly projects: ReadonlyArray<PluginHostProject>;
  readonly providers: ReadonlyArray<PluginHostProvider>;
  readonly editor: {
    readonly available: boolean;
    readonly label?: string | undefined;
  };
  readonly attachments?: PluginHostAttachmentCapabilities | undefined;
}

export interface PluginThreadAttachmentInput {
  readonly file: File;
  readonly name?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface PluginModelSelectionInput {
  readonly providerId: string;
  readonly modelSlug: string;
  readonly options?:
    | ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
    | undefined;
}

export interface PluginStartThreadRequest {
  readonly projectId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly branch?: string | undefined;
  readonly prepareWorktree?:
    | {
        readonly baseBranch: string;
        readonly branch?: string | undefined;
        readonly startFromOrigin?: boolean | undefined;
      }
    | undefined;
  readonly title: string;
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<PluginThreadAttachmentInput> | undefined;
  readonly modelSelection?: PluginModelSelectionInput | undefined;
  readonly interactionMode?: "default" | "plan" | undefined;
  readonly focus?: boolean | undefined;
  readonly group?: string | undefined;
  readonly skipPersonalContext?: boolean | undefined;
}

export type PluginStartThreadResult =
  | {
      readonly ok: true;
      readonly threadId: string;
      readonly environmentId: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface PluginSendThreadRequest {
  readonly threadId: string;
  readonly environmentId?: string | undefined;
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<PluginThreadAttachmentInput> | undefined;
  readonly title?: string | undefined;
  readonly focus?: boolean | undefined;
  readonly skipPersonalContext?: boolean | undefined;
}

export type PluginSendThreadResult =
  | {
      readonly ok: true;
      readonly threadId: string;
      readonly environmentId: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface PluginPrepareWorktreeRequest {
  readonly cwd: string;
  readonly existingWorktreePath?: string | undefined;
  readonly branch?: string | undefined;
  readonly baseBranch?: string | undefined;
}

export type PluginPrepareWorktreeResult =
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly worktreePath: string;
      readonly branch: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface PluginOpenDiffRequest {
  readonly threadId?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly branch?: string | undefined;
  readonly scope?: "unstaged" | "branch" | undefined;
  readonly commit?: string | undefined;
  readonly title?: string | undefined;
}

export type PluginOpenDiffResult =
  | {
      readonly ok: true;
      readonly threadId: string;
      readonly environmentId: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type PluginOpenInEditorResult =
  | {
      readonly ok: true;
      readonly editor: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface PluginHeaderInset {
  readonly left: number;
  readonly right: number;
  readonly height?: number | undefined;
}

export interface PluginNavigationEvent {
  readonly subpath?: string | undefined;
  readonly search: Record<string, string>;
}

export interface PluginToastInput {
  readonly title: string;
  readonly description?: string | undefined;
  readonly type?: "info" | "success" | "warning" | "error" | undefined;
}

export interface PluginBusEvent<T = unknown> {
  readonly from: string;
  readonly topic: string;
  readonly payload: T;
  readonly at: string;
}

export type PluginBusHandler<T = unknown> = (event: PluginBusEvent<T>) => void;

export interface PluginServiceContext {
  readonly from: string;
  readonly signal: AbortSignal;
}

export type PluginServiceHandler<TPayload = unknown, TResult = unknown> = (
  payload: TPayload,
  ctx: PluginServiceContext,
) => TResult | Promise<TResult>;

export type PluginInvokeErrorCode = "not_installed" | "not_found" | "timeout" | "aborted" | "error";

export interface PluginInvokeOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type PluginInvokeResult<T = unknown> =
  | {
      readonly ok: true;
      readonly data: T;
    }
  | {
      readonly ok: false;
      readonly code: PluginInvokeErrorCode;
      readonly error: string;
    };

export interface PluginAvailabilityInfo {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly hasMainView: boolean;
  readonly services: ReadonlyArray<string>;
}

export interface PluginHostMcpServerSummary {
  readonly name: string;
  readonly enabled: boolean;
  readonly transportType: "http" | "stdio" | "other";
  readonly url?: string | undefined;
}

export interface PluginOpenAuthBrowserRequest {
  readonly url: string;
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly profileId?: string | undefined;
  readonly proxyServer?: string | undefined;
}

export interface PluginAuthBrowserHandle {
  readonly close: () => void;
  /**
   * Reads explicitly allowlisted cookies scoped strictly to this auth browser session's
   * initial origin (`Path=/`). Returns `null` only when this modal session has been closed
   * or replaced; throws on RPC/network failures or when the remote server does not support it.
   */
  readonly readCookies?: (
    names: ReadonlyArray<string>,
  ) => Promise<Readonly<Record<string, string>> | null>;
}

export interface CtPluginHostSdk {
  readonly apiVersion: 1;
  readonly hostInfo: {
    readonly id: string;
    readonly name: string;
  };
  readonly threads: {
    getSnapshot(): ReadonlyArray<PluginHostThread>;
    subscribe(listener: () => void): () => void;
    start(req: PluginStartThreadRequest): Promise<PluginStartThreadResult>;
    send(req: PluginSendThreadRequest): Promise<PluginSendThreadResult>;
    focus(threadId: string, environmentId?: string): boolean;
  };
  readonly workspace: {
    getSnapshot(): PluginHostWorkspaceSnapshot;
    subscribe(listener: () => void): () => void;
    prepareWorktree(req: PluginPrepareWorktreeRequest): Promise<PluginPrepareWorktreeResult>;
    openDiff(req: PluginOpenDiffRequest): Promise<PluginOpenDiffResult>;
    openInEditor(path: string): Promise<PluginOpenInEditorResult>;
  };
  readonly ui: {
    getTheme(): "light" | "dark";
    subscribeTheme(listener: () => void): () => void;
    getHeaderInset(): PluginHeaderInset;
    subscribeHeaderInset(listener: () => void): () => void;
    setNotification(summary: PluginNotificationSummary | null): void;
    navigateToPlugin(subpath?: string, search?: Record<string, string>): void;
    openPluginModal(subpath?: string, search?: Record<string, string>): void;
    closePluginModal(): void;
    openRightDrawer(subpath?: string, search?: Record<string, string>): void;
    closeRightDrawer(): void;
    toggleRightDrawer(subpath?: string, search?: Record<string, string>): void;
    isRightDrawerOpen(): boolean;
    navigateToMainApp(): void;
    toast(input: PluginToastInput): void;
    openAuthBrowser?(req: PluginOpenAuthBrowserRequest): PluginAuthBrowserHandle | null;
    closeAuthBrowser?(): void;
  };
  readonly api: {
    fetch(path: string, init?: RequestInit): Promise<Response>;
  };
  readonly events: {
    onNavigate(handler: (nav: PluginNavigationEvent) => void): () => void;
  };
  readonly plugins: {
    isAvailable(pluginId: string): boolean;
    listAvailable(): ReadonlyArray<PluginAvailabilityInfo>;
    subscribeAvailability(listener: () => void): () => void;
    navigate(pluginId: string, subpath?: string, search?: Record<string, string>): boolean;
    openSettings(pluginId: string, search?: Record<string, string>): boolean;
    invoke<T = unknown>(
      pluginId: string,
      serviceName: string,
      payload?: unknown,
      options?: PluginInvokeOptions,
    ): Promise<PluginInvokeResult<T>>;
  };
  readonly mcp?: {
    listServers(): ReadonlyArray<PluginHostMcpServerSummary>;
    subscribe(listener: () => void): () => void;
    openSettings(): boolean;
  };
  readonly bus: {
    emit(topic: string, payload?: unknown): void;
    on<T = unknown>(topic: string, handler: PluginBusHandler<T>): () => void;
  };
}

export interface PluginMainViewProps {
  readonly pluginId: string;
  readonly active: boolean;
  readonly container?: PluginViewContainer | undefined;
  readonly search: Record<string, string>;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface PluginRightDrawerProps {
  readonly pluginId: string;
  readonly active: boolean;
  readonly container?: PluginViewContainer | undefined;
  readonly search: Record<string, string>;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface PluginHeaderActionProps {
  readonly pluginId: string;
  readonly threadId?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface PluginSidebarFooterProps {
  readonly pluginId: string;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface PluginComposerActionProps {
  readonly pluginId: string;
  readonly threadId?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly insertText?: ((text: string) => void) | undefined;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface PluginThreadSlotProps {
  readonly pluginId: string;
  readonly threadId: string;
  readonly environmentId: string;
  readonly projectId?: string | undefined;
  readonly isDraft?: boolean | undefined;
  readonly title?: string | undefined;
  readonly branch?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly rootThreadId?: string | null | undefined;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface PluginThreadBannerProps {
  readonly pluginId: string;
  readonly threadId: string;
  readonly environmentId: string;
  readonly projectId?: string | undefined;
  readonly isDraft?: boolean | undefined;
  readonly branch?: string | null | undefined;
  readonly insertComposerText?:
    | ((
        text: string,
        options?: {
          readonly onlyIfEmpty?: boolean | undefined;
          readonly focus?: boolean | undefined;
        },
      ) => void)
    | undefined;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface PluginTabRenderProps {
  readonly pluginId: string;
  readonly active: boolean;
  readonly inOverflowMenu: boolean;
  readonly notification: PluginNotificationSummary | null;
  readonly status: PluginTabRuntimeStatus;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface PluginTabRegistration {
  readonly label?: string | undefined;
  readonly icon?: string | undefined;
  readonly badgeStyle?: PluginTabBadgeStyle | undefined;
  readonly render?: ComponentType<PluginTabRenderProps> | undefined;
}

export type PluginSettingsSectionKind = "config" | "diagnostics";

export interface PluginSettingsSectionProps {
  readonly pluginId: string;
  readonly plugin: PluginRecordView;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
  readonly search?: Readonly<Record<string, string>> | undefined;
  /** Section to show; only passed to plugins that declare `sections`. */
  readonly section?: PluginSettingsSectionKind | undefined;
  readonly onSectionChange?: ((section: PluginSettingsSectionKind) => void) | undefined;
}

export interface PluginSettingsRegistration {
  readonly Component: ComponentType<PluginSettingsSectionProps>;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  /** Sections `Component` can show separately; the host gives each its own tab. */
  readonly sections?: ReadonlyArray<PluginSettingsSectionKind> | undefined;
}

export interface PluginSearchItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly category?: string | undefined;
  readonly icon?: string | undefined;
  readonly badge?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly score?: number | undefined;
  readonly onSelect: () => void | Promise<void>;
}

export interface PluginSearchContext {
  readonly signal: AbortSignal;
  readonly limit: number;
  readonly activePluginId: string | null;
}

export interface PluginSearchRegistration {
  readonly placeholder?: string | undefined;
  search(
    query: string,
    ctx: PluginSearchContext,
  ): ReadonlyArray<PluginSearchItem> | Promise<ReadonlyArray<PluginSearchItem>>;
}

export interface PluginCommandDefinition {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly icon?: string | undefined;
  readonly searchTerms?: ReadonlyArray<string> | undefined;
  readonly shortcut?: string | undefined;
  readonly run: () => void | Promise<void>;
}

export type PluginSidebarUtilityBadgeStyle = "count" | "dot" | "none";

export interface PluginSidebarUtilityRegistration {
  readonly label?: string | undefined;
  readonly icon?: string | undefined;
  readonly order?: number | undefined;
  readonly badgeStyle?: PluginSidebarUtilityBadgeStyle | undefined;
  readonly onClick?: (() => void | Promise<void>) | undefined;
}

export interface CtPluginRegistration {
  readonly tab?: PluginTabRegistration | undefined;
  readonly mainView?:
    | {
        readonly Component: ComponentType<PluginMainViewProps>;
        readonly keepAlive?: boolean | undefined;
      }
    | undefined;
  readonly settings?: PluginSettingsRegistration | undefined;
  readonly search?: PluginSearchRegistration | undefined;
  readonly rightDrawer?:
    | {
        readonly Component: ComponentType<PluginRightDrawerProps>;
        readonly title?: string | undefined;
        readonly icon?: string | undefined;
        readonly keepAlive?: boolean | undefined;
        readonly defaultWidth?: number | undefined;
      }
    | undefined;
  readonly headerAction?: ComponentType<PluginHeaderActionProps> | undefined;
  readonly sidebarFooter?: ComponentType<PluginSidebarFooterProps> | undefined;
  readonly sidebarUtility?: PluginSidebarUtilityRegistration | undefined;
  readonly composerAction?: ComponentType<PluginComposerActionProps> | undefined;
  readonly threadPanel?:
    | {
        readonly order?: number | undefined;
        readonly Card?: ComponentType<PluginThreadSlotProps> | undefined;
        readonly PopoverRow?: ComponentType<PluginThreadSlotProps> | undefined;
      }
    | undefined;
  readonly threadBanner?: ComponentType<PluginThreadBannerProps> | undefined;
  readonly commands?: ReadonlyArray<PluginCommandDefinition> | undefined;
  readonly supportedContainers?: ReadonlyArray<PluginViewContainer> | undefined;
  readonly services?: Readonly<Record<string, PluginServiceHandler>> | undefined;
}

export type PluginAuthSessionPersistencePolicy =
  | "user_controlled"
  | "disabled_by_env"
  | "enabled_by_env";

export interface PluginAuthSessionSettings {
  readonly enabled: boolean;
  readonly userEnabled: boolean;
  readonly policy: PluginAuthSessionPersistencePolicy;
  readonly hasPersistedSession: boolean;
  readonly savedAt: number | null;
}

export interface CtPluginContext {
  readonly pluginId: string;
  readonly manifest: CtPluginManifest;
  readonly host: CtPluginHostSdk;
  readonly uiKit: CtPluginUiKit;
}

export interface CtPluginModule {
  activate(
    ctx: CtPluginContext,
  ): CtPluginRegistration | void | Promise<CtPluginRegistration | void>;
  deactivate?(): void | Promise<void>;
}

export interface CtPluginRuntimeGlobal {
  readonly apiVersion: 1;
  readonly React: typeof React;
  readonly ReactDOM: typeof ReactDOM;
  readonly jsxRuntime: typeof jsxRuntime;
  readonly lucide: typeof LucideIcons;
  readonly uiKit: CtPluginUiKit;
}

declare global {
  interface Window {
    __CT_PLUGIN_RUNTIME__?: CtPluginRuntimeGlobal;
  }
}
