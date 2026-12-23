import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "../provider/CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext (CT)", () => {
  it("includes t3_code_plugins within Codex's per-entry cap when installedPluginsSummary is set", () => {
    const runtime = {
      model: "custom-model",
      modelName: "Custom 🦊 Model",
      reasoningEffort: "xhigh",
    };
    const withoutPlugins = buildCodexAdditionalContext(runtime, { browser: true, device: true });
    NodeAssert.equal(withoutPlugins.t3_code_plugins, undefined);

    const withPlugins = buildCodexAdditionalContext(runtime, {
      browser: true,
      device: true,
      installedPluginsSummary: `CT Ops (${"日志查询/Kibana/MySQL ".repeat(50)})`.slice(0, 1_200),
    });
    NodeAssert.ok(
      withPlugins.t3_code_plugins?.value.includes("## Installed plugins"),
      "expected t3_code_plugins entry when installedPluginsSummary is set",
    );

    for (const [key, entry] of Object.entries(withPlugins)) {
      const bytes = Buffer.byteLength(entry.value, "utf8");
      const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
      NodeAssert.ok(
        bytes <= limit,
        `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes`,
      );
    }
  });
});
