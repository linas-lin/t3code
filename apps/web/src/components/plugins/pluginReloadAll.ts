import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { toastManager } from "../ui/toast";
import { usePluginStore, type ReloadPluginsResult } from "./pluginStore";

export async function reloadAllPluginsWithToast(
  pluginIds?: ReadonlyArray<string>,
): Promise<ReloadPluginsResult> {
  const result = await usePluginStore.getState().reloadPlugins(pluginIds);
  if (result.attempted.length === 0) {
    return result;
  }

  const pluginsById = new Map(
    usePluginStore.getState().plugins.map((plugin) => [plugin.id, plugin] as const),
  );
  const formatFailure = (entry: { readonly pluginId: string; readonly error: string }) => {
    const label = pluginsById.get(entry.pluginId)?.manifest?.name ?? entry.pluginId;
    return `${label}: ${entry.error}`;
  };

  if (result.failed.length === 0) {
    toastManager.add({
      type: "success",
      title:
        result.succeeded.length === 1
          ? m(msg("Reloaded 1 plugin"))
          : m(msg`Reloaded ${{ count: result.succeeded.length }} plugins`),
    });
    return result;
  }

  const failureDetails = result.failed.map(formatFailure).join("; ");

  if (result.succeeded.length > 0) {
    toastManager.add({
      type: "warning",
      title: m(
        msg`Reloaded ${{ succeeded: result.succeeded.length }} of ${{ total: result.attempted.length }} plugins`,
      ),
      description: failureDetails,
    });
    return result;
  }

  toastManager.add({
    type: "error",
    title:
      result.failed.length === 1
        ? m(msg("Failed to reload 1 plugin"))
        : m(msg`Failed to reload ${{ count: result.failed.length }} plugins`),
    description: failureDetails,
  });
  return result;
}
