import { createFileRoute } from "@tanstack/react-router";

// Rendered by CtPluginsWorkspaceShell inside PluginHostLayer so keepAlive plugin tabs persist across route switches.
function PluginsIndexRouteComponent() {
  return null;
}

export const Route = createFileRoute("/_chat/plugins/")({
  component: PluginsIndexRouteComponent,
});
