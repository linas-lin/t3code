import { describe, expect, it } from "vite-plus/test";
import { isCiEnvironment, isRelayTracingEnabled } from "../otelEnvironment.ts";

describe("otelEnvironment CT defaults", () => {
  it("disables relay tracing by default even outside CI", () => {
    expect(isCiEnvironment({})).toBe(false);
    expect(isCiEnvironment({ CI: "true" })).toBe(true);
    expect(isRelayTracingEnabled({})).toBe(false);
    expect(isRelayTracingEnabled({ T3CODE_TELEMETRY_ENABLED: "true" })).toBe(true);
  });
});
