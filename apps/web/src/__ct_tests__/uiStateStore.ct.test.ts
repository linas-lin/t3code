import { describe, expect, it } from "vite-plus/test";

import {
  parsePersistedState,
  setThreadGroupExpanded,
  toggleThreadGroupExpanded,
  type UiState,
} from "../uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    threadGroupExpandedByKey: {},
    projectOrder: [],
    sidebarProjectScopeKeys: [],
    threadLastVisitedAtById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
    ...overrides,
  };
}

describe("uiStateStore thread groups (CT)", () => {
  it("toggles and persists per-project thread group expansion keys", () => {
    const initialState = makeUiState();
    const collapsed = toggleThreadGroupExpanded(initialState, "proj-a::BLUE-123");
    expect(collapsed.threadGroupExpandedByKey["proj-a::BLUE-123"]).toBe(false);
    const expanded = setThreadGroupExpanded(collapsed, "proj-a::BLUE-123", true);
    expect(expanded.threadGroupExpandedByKey["proj-a::BLUE-123"]).toBe(true);

    const parsed = parsePersistedState({
      threadGroupExpandedByKey: {
        "proj-a::BLUE-123": false,
        "proj-b::BLUE-123": true,
      },
    });
    expect(parsed.threadGroupExpandedByKey).toEqual({
      "proj-a::BLUE-123": false,
      "proj-b::BLUE-123": true,
    });
  });
});
