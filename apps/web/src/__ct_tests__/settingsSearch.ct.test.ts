import { describe, expect, it } from "vite-plus/test";

import { searchSettings } from "../components/settings/settingsSearch";

describe("searchSettings (CT)", () => {
  it("finds Personal Agent in Personal settings and active/unread sidebar focus in Threads", () => {
    const personalItem = searchSettings("personal agent")[0];
    expect(personalItem).toMatchObject({
      id: "personal-agent",
      to: "/settings/personal",
    });
    expect(personalItem?.scope).toBeUndefined();
    expect(searchSettings("active & unread")[0]).toMatchObject({
      id: "sidebar-focus-top",
      to: "/settings/threads",
    });
  });
});
