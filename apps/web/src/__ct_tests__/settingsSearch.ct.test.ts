import { describe, expect, it } from "vite-plus/test";

import { searchSettings } from "../components/settings/settingsSearch";

describe("searchSettings (CT)", () => {
  it("excludes removed built-in personal settings and finds active/recent sidebar focus in Threads", () => {
    expect(searchSettings("personal agent").some((item) => item.id.startsWith("personal-"))).toBe(
      false,
    );
    expect(searchSettings("active & recent")[0]).toMatchObject({
      id: "sidebar-focus-top",
      to: "/settings/threads",
    });
    expect(searchSettings("recent threads window")[0]).toMatchObject({
      id: "sidebar-focus-recent-window",
      to: "/settings/threads",
    });
  });
});
