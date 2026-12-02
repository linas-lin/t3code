import type { PluginRecordView, PluginWorkspaceBindingView } from "./pluginTypes";

/** Required bindings that are not bound keep the backend stopped and replace the plugin's main view. */
export function isPluginWorkspaceBlocked(plugin: PluginRecordView | undefined): boolean {
  const binding = plugin?.workspaceBinding;
  return Boolean(binding?.required && binding.status !== "bound");
}

/**
 * An optional plugin sharing a collection binding defers to a required sibling's card. Returns
 * that sibling, or null when this plugin should render the full card itself.
 */
export function findSharedWorkspaceBindingOwner(
  plugin: PluginRecordView,
  plugins: ReadonlyArray<PluginRecordView>,
): PluginRecordView | null {
  const binding = plugin.workspaceBinding;
  if (!binding || binding.scope !== "collection" || binding.required) return null;
  for (const id of binding.affectedPluginIds) {
    if (id === plugin.id) continue;
    const sibling = plugins.find((item) => item.id === id);
    const siblingBinding = sibling?.workspaceBinding;
    if (siblingBinding?.required && siblingBinding.scopeKey === binding.scopeKey) return sibling!;
  }
  return null;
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
