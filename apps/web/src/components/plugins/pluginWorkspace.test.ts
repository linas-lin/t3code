import { describe, expect, it } from "vite-plus/test";

import type { PluginRecordView, PluginWorkspaceBindingView } from "./pluginTypes";
import { buildWorkspaceOnboardingThread, isPluginWorkspaceBlocked } from "./pluginWorkspace";

const binding: PluginWorkspaceBindingView = {
  declared: true,
  required: true,
  label: "ct-studio",
  scope: "collection",
  scopeKey: "repo:abc",
  status: "unbound",
  root: null,
  matchedRemote: null,
  bindingSource: null,
  invalidReason: null,
  repos: [],
  markers: [],
  onboarding: "docs/ct-plugins-onboarding.md",
  onboardingAvailable: false,
  suggestedCloneUrl: null,
  suggestedCloneDir: null,
  affectedPluginIds: [],
};

function record(workspaceBinding?: PluginWorkspaceBindingView | null): PluginRecordView {
  return {
    id: "p",
    source: { kind: "local", path: "/p" },
    rootDir: "/p",
    enabled: true,
    installedAt: "",
    updatedAt: "",
    reloadNonce: 0,
    manifest: null,
    manifestError: null,
    uiReady: false,
    backend: { configured: false, activation: null, status: "none", error: null, startedAt: null },
    ...(workspaceBinding !== undefined ? { workspaceBinding } : {}),
  };
}

describe("pluginWorkspace", () => {
  it("blocks only required bindings that are not bound", () => {
    expect(isPluginWorkspaceBlocked(undefined)).toBe(false);
    expect(isPluginWorkspaceBlocked(record())).toBe(false);
    expect(isPluginWorkspaceBlocked(record(null))).toBe(false);
    expect(isPluginWorkspaceBlocked(record(binding))).toBe(true);
    expect(isPluginWorkspaceBlocked(record({ ...binding, status: "invalid" }))).toBe(true);
    expect(isPluginWorkspaceBlocked(record({ ...binding, status: "bound" }))).toBe(false);
    expect(isPluginWorkspaceBlocked(record({ ...binding, required: false }))).toBe(false);
  });

  it("builds the onboarding prompt from the declared guide and affected plugins", () => {
    const thread = buildWorkspaceOnboardingThread(binding, ["Tasks", "业务大盘"]);
    expect(thread.title).toBe("ct-studio 本机接入");
    expect(thread.prompt).toContain("`docs/ct-plugins-onboarding.md`");
    expect(thread.prompt).toContain("带我完成 ct-studio 的本机接入");
    expect(thread.prompt).toContain("凭据由我自己写入");
    expect(thread.prompt).toContain("Tasks、业务大盘");
    expect(buildWorkspaceOnboardingThread(binding, []).prompt).not.toContain("影响这些插件");
  });
});
