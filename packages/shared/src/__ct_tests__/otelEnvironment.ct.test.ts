import { describe, expect, it } from "vite-plus/test";
import { isRelayTracingEnabled, resolveTelemetryStatus } from "../otelEnvironment.ts";

describe("otelEnvironment CT defaults", () => {
  it("disables telemetry and relay tracing by default even outside CI", () => {
    expect(resolveTelemetryStatus({ env: {} })).toEqual({
      effectiveTier: "off",
      configuredTier: "off",
    });
    expect(resolveTelemetryStatus({ env: { CI: "true" }, configuredTier: "full" }).lockDetail).toBe(
      "CI",
    );
    expect(isRelayTracingEnabled({})).toBe(false);
    expect(isRelayTracingEnabled({ T3CODE_TELEMETRY_ENABLED: "true" })).toBe(true);
  });
});
