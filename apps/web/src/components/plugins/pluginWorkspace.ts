import type { PluginRecordView, PluginWorkspaceBindingView } from "./pluginTypes";

/** Required bindings that are not bound keep the backend stopped and replace the plugin's main view. */
export function isPluginWorkspaceBlocked(plugin: PluginRecordView | undefined): boolean {
  const binding = plugin?.workspaceBinding;
  return Boolean(binding?.required && binding.status !== "bound");
}

export interface CollectionWorkspaceBindingEntry {
  readonly scopeKey: string;
  readonly plugin: PluginRecordView;
  readonly binding: PluginWorkspaceBindingView;
}

/**
 * Deduplicates collection-scoped workspace bindings by `scopeKey` for centralized management in
 * Manage plugins. Prefers an enabled required plugin as the representative entry so the collection
 * label and `required` flag reflect the strictest consumer in that scope.
 */
export function collectCollectionWorkspaceBindings(
  plugins: ReadonlyArray<PluginRecordView>,
): ReadonlyArray<CollectionWorkspaceBindingEntry> {
  const byScope = new Map<string, CollectionWorkspaceBindingEntry>();
  for (const plugin of plugins) {
    const binding = plugin.workspaceBinding;
    if (!binding || binding.scope !== "collection") continue;
    const existing = byScope.get(binding.scopeKey);
    if (!existing) {
      byScope.set(binding.scopeKey, { scopeKey: binding.scopeKey, plugin, binding });
      continue;
    }
    const existingRank = (existing.binding.required ? 2 : 0) + (existing.plugin.enabled ? 1 : 0);
    const candidateRank = (binding.required ? 2 : 0) + (plugin.enabled ? 1 : 0);
    const preferred = candidateRank > existingRank ? { plugin, binding } : existing;
    const mergedBinding: PluginWorkspaceBindingView = {
      ...preferred.binding,
      required: existing.binding.required || binding.required,
      onboardingAvailable: existing.binding.onboardingAvailable || binding.onboardingAvailable,
    };
    byScope.set(binding.scopeKey, {
      scopeKey: binding.scopeKey,
      plugin: preferred.plugin,
      binding: mergedBinding,
    });
  }
  return [...byScope.values()];
}

export function buildWorkspaceOnboardingThread(
  binding: PluginWorkspaceBindingView,
  pluginNames: ReadonlyArray<string>,
): { readonly title: string; readonly prompt: string } {
  const affected =
    pluginNames.length > 0 ? `\n\n这次接入会影响这些插件：${pluginNames.join("、")}。` : "";
  return {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- the thread title and prompt are agent input, sent verbatim
    title: `${binding.label} 本机接入`,
    prompt: `请阅读并按 \`${binding.onboarding}\` 的指引，带我完成 ${binding.label} 的本机接入：逐项检查、能自动完成的直接做，需要我决定或提供凭据的先问我；凭据由我自己写入。${affected}`,
  };
}
