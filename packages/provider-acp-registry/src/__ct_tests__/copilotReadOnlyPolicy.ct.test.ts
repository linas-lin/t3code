import { describe, expect, it } from "vite-plus/test";
import { copilotSessionConfigForPolicy } from "../server/copilotAcp.ts";

describe("copilotSessionConfigForPolicy", () => {
  it("forces allow_all to off under a readOnly sandbox policy", () => {
    expect(
      copilotSessionConfigForPolicy({
        sandboxPolicy: {
          type: "readOnly",
          access: { type: "fullAccess" },
          networkAccess: false,
        },
      }),
    ).toEqual([{ id: "allow_all", value: "off" }]);
  });

  it("leaves non-read-only sessions unchanged", () => {
    expect(copilotSessionConfigForPolicy({})).toEqual([]);
    expect(copilotSessionConfigForPolicy({ sandboxPolicy: undefined })).toEqual([]);
    expect(copilotSessionConfigForPolicy({ sandboxPolicy: { type: "workspaceWrite" } })).toEqual(
      [],
    );
    expect(copilotSessionConfigForPolicy({ sandboxPolicy: { type: "dangerFullAccess" } })).toEqual(
      [],
    );
  });
});
