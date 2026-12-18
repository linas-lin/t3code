import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { type SidebarRouteReveal, useActiveRowReveal } from "../sidebar/routeReveal";
import {
  isMirrorRouteRevealInPlace,
  type MirrorRouteRevealIntent,
  shouldClearMirrorRouteRevealIntent,
} from "./sidebarFocusSection";

const ROW_HEIGHT_PX = 24;

function FocusMirrorRevealHarness(props: {
  readonly reveal: SidebarRouteReveal;
  readonly focusKeys: ReadonlyArray<string>;
  readonly projectKeys: ReadonlyArray<string>;
  readonly activeKey: string | null;
  readonly onNavigate: (key: string) => void;
}) {
  const [mirrorIntent, setMirrorIntent] = useState<MirrorRouteRevealIntent | null>(null);
  const inPlace = isMirrorRouteRevealInPlace(mirrorIntent, props.activeKey);
  const revealActiveRow = useActiveRowReveal(props.reveal, props.activeKey, inPlace);
  if (shouldClearMirrorRouteRevealIntent(mirrorIntent, props.activeKey)) {
    setMirrorIntent(null);
  }

  return (
    <div
      data-testid="sidebar-viewport"
      style={{ height: ROW_HEIGHT_PX * 6, overflowY: "auto", margin: 0 }}
    >
      <ul aria-label="Active & Recent" style={{ margin: 0, padding: 0 }}>
        {props.focusKeys.map((key) => (
          <li key={`focus:${key}`} style={{ listStyle: "none", height: ROW_HEIGHT_PX }}>
            <button
              type="button"
              data-testid={`focus-${key}`}
              onClick={() => {
                if (key !== props.activeKey) {
                  setMirrorIntent({ fromKey: props.activeKey, targetKey: key });
                }
                props.onNavigate(key);
              }}
              style={{ height: ROW_HEIGHT_PX }}
            >
              focus-{key}
            </button>
          </li>
        ))}
      </ul>
      <ul aria-label="Project Threads" style={{ margin: 0, padding: 0 }}>
        {props.projectKeys.map((key) => (
          <li
            key={key}
            data-testid={`project-${key}`}
            ref={key === props.activeKey ? (row) => revealActiveRow(row, key) : undefined}
            style={{ listStyle: "none", height: ROW_HEIGHT_PX }}
          >
            project-{key}
          </li>
        ))}
      </ul>
    </div>
  );
}

const keys = Array.from({ length: 50 }, (_, index) => `thread-${index}`);
const newReveal = (): SidebarRouteReveal => ({ observedKey: null, pendingKey: null });

describe("sidebar focus mirror route reveal", () => {
  it("keeps the sidebar at the top focus shelf when clicking a mirror row, while preserving external route reveals", async () => {
    const reveal = newReveal();
    let currentKey = "thread-0";

    const Wrapper = (props: { readonly activeKey: string }) => (
      <FocusMirrorRevealHarness
        reveal={reveal}
        focusKeys={["thread-40", "thread-45"]}
        projectKeys={keys}
        activeKey={props.activeKey}
        onNavigate={(nextKey) => {
          currentKey = nextKey;
        }}
      />
    );

    await using screen = await render(<Wrapper activeKey={currentKey} />, { router: false });
    const viewport = screen.getByTestId("sidebar-viewport").element() as HTMLElement;
    const lowerTarget = screen.getByTestId("project-thread-40");
    await expect.element(lowerTarget).not.toBeInViewport();
    expect(viewport.scrollTop).toBe(0);

    using scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    await userEvent.click(screen.getByTestId("focus-thread-40"));
    await screen.rerender(<Wrapper activeKey={currentKey} />);

    await vi.waitFor(() => expect(reveal.pendingKey).toBeNull());
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(viewport.scrollTop).toBe(0);
    await expect.element(lowerTarget).not.toBeInViewport();

    // External navigation (command palette / history) to another thread still reveals its row.
    currentKey = "thread-35";
    await screen.rerender(<Wrapper activeKey={currentKey} />);
    await expect.element(screen.getByTestId("project-thread-35")).toBeInViewport();

    // Returning externally to the previously mirror-clicked thread also reveals again (no stale intent).
    viewport.scrollTop = 0;
    currentKey = "thread-40";
    await screen.rerender(<Wrapper activeKey={currentKey} />);
    await expect.element(lowerTarget).toBeInViewport();
  });
});
