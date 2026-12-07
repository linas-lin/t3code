import { useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import type { ReactElement } from "react";

import { reloadAllPluginsWithToast } from "./pluginReloadAll";
import { PluginIcon } from "./pluginRuntime";
import { usePluginStore } from "./pluginStore";

export interface PluginCommandPaletteItem {
  readonly kind: "action";
  readonly value: string;
  readonly searchTerms: string[];
  readonly title: string;
  readonly description: string;
  readonly icon: ReactElement;
  readonly run: () => Promise<void>;
}

export function usePluginCommandItems(iconClassName: string): PluginCommandPaletteItem[] {
  const gt = useGT();
  const installedPlugins = usePluginStore((state) => state.plugins);
  const pluginRuntimeById = usePluginStore((state) => state.runtimeById);

  const items: PluginCommandPaletteItem[] = [];
  let hasEnabledPlugin = false;
  for (const plugin of installedPlugins) {
    if (!plugin.enabled) continue;
    hasEnabledPlugin = true;
    const runtime = pluginRuntimeById[plugin.id];
    const commands = runtime?.status === "loaded" ? runtime.registration?.commands : undefined;
    if (!commands?.length) continue;
    const pluginName = plugin.manifest?.name ?? plugin.id;
    const defaultIconName =
      runtime?.registration?.tab?.icon ??
      plugin.manifest?.contributes?.tab?.icon ??
      plugin.manifest?.icon;
    for (const command of commands) {
      items.push({
        kind: "action",
        value: `plugin:${plugin.id}:${command.id}`,
        searchTerms: [plugin.id, pluginName, command.title, ...(command.searchTerms ?? [])],
        title: command.title,
        description: command.description ?? pluginName,
        icon: <PluginIcon name={command.icon ?? defaultIconName} className={iconClassName} />,
        run: async () => {
          await command.run();
        },
      });
    }
  }

  if (hasEnabledPlugin) {
    items.push({
      kind: "action",
      value: "plugin:host:reload-all",
      searchTerms: ["reload", "refresh", "plugins", "ct plugins", "重载", "刷新"],
      title: gt`Reload all CT plugins`,
      description: gt`Reload all enabled CT Code plugins`,
      icon: <RefreshCwIcon className={iconClassName} aria-hidden />,
      run: async () => {
        await reloadAllPluginsWithToast();
      },
    });
  }

  return items;
}
