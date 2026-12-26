import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { memo, useEffect, useRef } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { resolveShortcutCommand } from "~/keybindings";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { CtPluginsWorkspaceShell, parsePluginSearchString } from "./CtPluginsWorkspaceShell";
import { PluginAuthBrowserModal } from "./PluginAuthBrowserModal";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginRightDrawer } from "./PluginRightDrawer";
import { isPluginsWorkspacePathname } from "./PluginSidebarEntries";
import { useSyncPluginHostBridge } from "./pluginHostBridge";
import { mergeKeybindingsWithPlugins, pluginIdFromToggleCommand } from "./pluginKeybindings";
import { ensurePluginRuntimeGlobal } from "./pluginRuntime";
import { resolveEffectivePluginContainer, usePluginStore } from "./pluginStore";
import { PLUGIN_UI_KIT } from "./pluginUiKit";

const EMPTY_SEARCH: Record<string, string> = {};

function extractActivePluginId(pathname: string): string | null {
  const match = /^\/plugins\/([^/]+)/.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest("[data-keybinding-capture]") !== null) return true;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function PluginModalCloseButton({
  pluginName,
  onClose,
}: {
  readonly pluginName: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-plugin-modal-action="close"
            aria-label={gt`Close ${{ name: pluginName }} modal`}
            onClick={onClose}
            className="absolute right-0 bottom-full z-10 mb-2 inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-popover/90 text-muted-foreground shadow-lg backdrop-blur-md transition-colors hover:bg-popover hover:text-foreground sm:top-0 sm:right-auto sm:bottom-auto sm:left-full sm:mb-0 sm:ml-2.5"
          >
            <XIcon className="size-4" aria-hidden />
          </button>
        }
      />
      <TooltipPopup side="bottom">{gt`Close (Esc)`}</TooltipPopup>
    </Tooltip>
  );
}

export const PluginHostLayer = memo(function PluginHostLayer() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const pathname = useLocation({ select: (location) => location.pathname });
  const searchStr = useLocation({ select: (location) => location.searchStr });
  const isWorkspaceRoute = isPluginsWorkspacePathname(pathname);
  const activePluginId = extractActivePluginId(pathname);
  const routeSearch = isWorkspaceRoute ? parsePluginSearchString(searchStr) : EMPTY_SEARCH;
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const serverKeybindings = useAtomValue(primaryServerKeybindingsAtom);

  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const navigationById = usePluginStore((state) => state.navigationById);
  const modalPluginId = usePluginStore((state) => state.modalPluginId);
  const openPluginModal = usePluginStore((state) => state.openPluginModal);
  const closePluginModal = usePluginStore((state) => state.closePluginModal);
  const closeRightDrawer = usePluginStore((state) => state.closeRightDrawer);
  const closeWorkspaceSettings = usePluginStore((state) => state.closeWorkspaceSettings);
  const prevPathnameRef = useRef(pathname);

  const hasEnabledPlugins = plugins.some((plugin) => plugin.enabled);
  const isModalVisible =
    modalPluginId !== null && (!isWorkspaceRoute || activePluginId !== modalPluginId);

  useSyncPluginHostBridge({
    enabled: hasEnabledPlugins || isWorkspaceRoute,
    onOpenPluginModal: (pluginId, subpath, search) => {
      if (isWorkspaceRoute && activePluginId === pluginId) {
        return true;
      }
      const state = usePluginStore.getState();
      const plugin = state.plugins.find((item) => item.id === pluginId);
      const runtime = state.runtimeById[pluginId];
      if (
        !plugin?.enabled ||
        runtime?.status !== "loaded" ||
        !runtime.host ||
        (!runtime.registration?.mainView && !runtime.registration?.rightDrawer)
      ) {
        return false;
      }
      openPluginModal(pluginId, {
        ...(subpath !== undefined ? { subpath } : {}),
        ...(search !== undefined ? { search } : {}),
      });
      return true;
    },
    onClosePluginModal: closePluginModal,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses any open plugin quick-view modal and avoids duplicate shared-component right drawer when navigating to another route
  useEffect(() => {
    if (prevPathnameRef.current !== pathname) {
      prevPathnameRef.current = pathname;
      const state = usePluginStore.getState();
      if (state.modalPluginId !== null) {
        closePluginModal();
      }
      if (!isWorkspaceRoute && state.workspaceSettingsOpen) {
        closeWorkspaceSettings();
      }
      if (
        activePluginId !== null &&
        state.rightDrawerOpen &&
        state.activeRightDrawerPluginId === activePluginId
      ) {
        const reg = state.runtimeById[activePluginId]?.registration;
        const sharesViewComponent = !reg?.rightDrawer || !reg?.mainView;
        if (sharesViewComponent) {
          closeRightDrawer();
        }
      }
    }
  }, [
    pathname,
    isWorkspaceRoute,
    activePluginId,
    closePluginModal,
    closeRightDrawer,
    closeWorkspaceSettings,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the plugin quick-view modal on Escape
  useEffect(() => {
    if (!isModalVisible) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (isCommandPaletteOpen() || isModelPickerOpen()) return;
      event.preventDefault();
      closePluginModal();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [isModalVisible, closePluginModal]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures the global plugin runtime object is registered before any plugin bundle executes
  useEffect(() => {
    ensurePluginRuntimeGlobal();
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches installed plugin metadata from the primary server and activates enabled plugins on boot
  useEffect(() => {
    if (primaryEnvironmentId === null) return;
    void usePluginStore.getState().refreshPlugins();
  }, [primaryEnvironmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for configured plugin toggle keybindings (falling back to manifest defaults) and dispatches to the user's preferred container
  useEffect(() => {
    const enabledPluginIds = new Set(
      plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.id),
    );
    if (enabledPluginIds.size === 0) return;

    const effectiveKeybindings = mergeKeybindingsWithPlugins(serverKeybindings, plugins);
    const hasPluginBindings = effectiveKeybindings.some((binding) => {
      const targetId = pluginIdFromToggleCommand(binding.command);
      return targetId !== null && enabledPluginIds.has(targetId);
    });
    if (!hasPluginBindings) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.defaultPrevented || event.isComposing) return;
      if (isCommandPaletteOpen() || isModelPickerOpen()) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]") !== null
      ) {
        return;
      }

      const command = resolveShortcutCommand(event, effectiveKeybindings, {
        context: {
          editableFocus: isEditableShortcutTarget(event.target),
        },
      });
      const targetPluginId = pluginIdFromToggleCommand(command);
      if (!targetPluginId || !enabledPluginIds.has(targetPluginId)) return;
      if (!event.metaKey && !event.ctrlKey && isEditableShortcutTarget(event.target)) {
        return;
      }

      event.preventDefault();
      const storeState = usePluginStore.getState();
      const targetPlugin = storeState.plugins.find((item) => item.id === targetPluginId);
      const targetRuntime = storeState.runtimeById[targetPluginId];
      const effectiveContainer = resolveEffectivePluginContainer(
        targetRuntime?.registration,
        storeState.layoutPreferencesById[targetPluginId],
        targetPlugin?.manifest,
      );

      if (effectiveContainer === "rightDrawer") {
        if (activePluginId === targetPluginId) {
          void navigateToMainApp();
          storeState.openRightDrawer(targetPluginId);
          return;
        }
        storeState.toggleRightDrawer(targetPluginId);
        return;
      }
      if (effectiveContainer === "modal") {
        if (activePluginId === targetPluginId) {
          void navigateToMainApp();
          return;
        }
        if (storeState.modalPluginId === targetPluginId) {
          storeState.closePluginModal();
        } else {
          storeState.openPluginModal(targetPluginId);
        }
        return;
      }
      if (activePluginId === targetPluginId && !storeState.workspaceSettingsOpen) {
        void navigateToMainApp();
      } else {
        storeState.closeWorkspaceSettings();
        if (
          storeState.rightDrawerOpen &&
          storeState.activeRightDrawerPluginId === targetPluginId &&
          (!targetRuntime?.registration?.rightDrawer || !targetRuntime?.registration?.mainView)
        ) {
          storeState.closeRightDrawer();
        }
        void navigate({
          to: "/plugins/$pluginId",
          params: { pluginId: targetPluginId },
        });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [plugins, serverKeybindings, activePluginId, navigate, navigateToMainApp]);

  const modalEntry = (() => {
    if (!isModalVisible || modalPluginId === null) return null;
    const plugin = plugins.find((item) => item.id === modalPluginId);
    if (!plugin?.enabled) return null;
    const runtime = runtimeById[plugin.id];
    const registration = runtime?.registration;
    if (runtime?.status !== "loaded" || !runtime.host || !registration) return null;
    const Component = registration.mainView?.Component ?? registration.rightDrawer?.Component;
    if (!Component) return null;
    const slot = registration.mainView ? "mainView" : "rightDrawer";
    return { plugin, runtime, Component, host: runtime.host, slot };
  })();

  return (
    <>
      <CtPluginsWorkspaceShell
        isWorkspaceRoute={isWorkspaceRoute}
        activePluginId={activePluginId}
        routeSearch={routeSearch}
      />
      {modalEntry ? (
        <main
          key={`modal:${modalEntry.plugin.id}`}
          data-slot="plugin-transient-modal"
          data-target-plugin-id={modalEntry.plugin.id}
          data-active="true"
          data-mode="modal"
          role="dialog"
          aria-modal
          aria-label={modalEntry.plugin.manifest?.name ?? modalEntry.plugin.id}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closePluginModal();
            }
          }}
          className="fixed inset-0 z-50 flex h-dvh w-screen items-center justify-center bg-black/55 p-4 pt-12 backdrop-blur-xs sm:px-14 sm:py-6"
        >
          <div className="relative flex h-[min(88vh,920px)] w-[min(calc(100vw-7rem),1360px)] max-sm:w-[min(94vw,1360px)] min-h-0 flex-col">
            <PluginModalCloseButton
              pluginName={modalEntry.plugin.manifest?.name ?? modalEntry.plugin.id}
              onClose={closePluginModal}
            />
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border/80 bg-background shadow-2xl">
              <PluginErrorBoundary
                pluginId={modalEntry.plugin.id}
                pluginName={modalEntry.plugin.manifest?.name ?? modalEntry.plugin.id}
                slot={modalEntry.slot}
                resetKey={modalEntry.runtime.loadedNonce ?? modalEntry.plugin.reloadNonce}
              >
                <modalEntry.Component
                  pluginId={modalEntry.plugin.id}
                  active
                  container="modal"
                  search={navigationById[modalEntry.plugin.id]?.search ?? EMPTY_SEARCH}
                  host={modalEntry.host}
                  uiKit={PLUGIN_UI_KIT}
                />
              </PluginErrorBoundary>
            </div>
          </div>
        </main>
      ) : null}
      <PluginRightDrawer />
      <PluginAuthBrowserModal />
    </>
  );
});
