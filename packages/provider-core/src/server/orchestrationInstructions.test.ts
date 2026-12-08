import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  buildPluginToolsInstructions,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("injects installed plugins summary across system, prompt, and ACP paths and re-delivers on change", () => {
    const summaryV1 = "CT Ops (Kibana/ES logs, MySQL/MongoDB, VPN)";
    const summaryV2 = "CT Ops (Kibana/ES logs); BA Lab (QA mutate)";

    assert.isUndefined(buildPluginToolsInstructions(undefined));
    assert.isUndefined(buildPluginToolsInstructions("   "));
    assert.include(buildPluginToolsInstructions(summaryV1), "## Installed plugins");
    assert.include(buildPluginToolsInstructions(summaryV1), summaryV1);

    // OpenCode system prompt
    assert.include(t3OrchestrationSystemPrompt(true, false, summaryV1), "## Installed plugins");
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## Installed plugins");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, false, summaryV1));

    // Cursor prompt-injected path: sends once, skips when unchanged, re-sends when summary changes
    const first = t3OrchestrationPrompt({
      prompt: "Check logs.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      installedPluginsSummary: summaryV1,
      deliveredPluginsSummary: undefined,
    });
    assert.include(first, summaryV1);

    const same = t3OrchestrationPrompt({
      prompt: "Check logs.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      installedPluginsSummary: summaryV1,
      deliveredPluginsSummary: summaryV1,
    });
    assert.equal(same, "Check logs.");

    const updated = t3OrchestrationPrompt({
      prompt: "Check logs.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      installedPluginsSummary: summaryV2,
      deliveredPluginsSummary: summaryV1,
    });
    assert.include(updated, summaryV2);
    assert.notInclude(updated, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());

    // ACP path: re-injects when installedPluginsSummary changes
    const acpV1 = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      installedPluginsSummary: summaryV1,
    } as const;
    assert.include(t3AcpPromptWithInstructions({ prompt: "Hi.", state: acpV1 }), summaryV1);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state: acpV1, previousState: acpV1 }),
      "Again.",
    );
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Now.",
        state: { ...acpV1, installedPluginsSummary: summaryV2 },
        previousState: acpV1,
      }),
      summaryV2,
    );
  });
});
