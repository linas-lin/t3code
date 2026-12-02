import { createFileRoute } from "@tanstack/react-router";

import {
  pluginSearchFromRaw,
  type PluginRouteSearch,
} from "../components/plugins/CtPluginsWorkspaceShell";
import { usePluginStore } from "../components/plugins/pluginStore";

function dispatchPluginRouteNavigation(pluginId: string, search: PluginRouteSearch) {
  const { subpath, ...rest } = search;
  usePluginStore.getState().dispatchPluginNavigation(pluginId, {
    ...(subpath ? { subpath } : {}),
    search: rest,
  });
}

// Rendered by CtPluginsWorkspaceShell inside PluginHostLayer so keepAlive plugin tabs persist across route switches.
function PluginRouteComponent() {
  return null;
}

export const Route = createFileRoute("/_chat/plugins/$pluginId")({
  onEnter: ({ params, search }) => {
    dispatchPluginRouteNavigation(params.pluginId, pluginSearchFromRaw(search));
  },
  onStay: ({ params, search }) => {
    dispatchPluginRouteNavigation(params.pluginId, pluginSearchFromRaw(search));
  },
  component: PluginRouteComponent,
});
