import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { useChatShortcuts } from "~/components/chat/useChatShortcuts";
import { render } from "../../test/render";

const stopBindings = DEFAULT_RESOLVED_KEYBINDINGS.filter(
  (binding) => binding.command === "thread.stop",
);

const shortcutContext = {
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
};

function Harness(props: {
  drawerMode: "sheet" | "dock" | null;
  drawerOpen?: boolean;
  stops: string[];
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: stopBindings,
    scriptKeybindings: [],
    getShortcutContext: (target) => {
      const composer = isElementOfAnyWindow(target) && target.tagName === "TEXTAREA";
      return {
        ...shortcutContext,
        composerFocus: composer,
        composerEmpty: composer && ("value" in target ? !target.value : true),
      };
    },
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: () => true,
        isModelPickerOpen: () => false,
        toggleModelPicker: () => {},
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {
      "thread.stop": () => void props.stops.push("stop"),
    },
    fallback: () => undefined,
  });

  return (
    <div>
      <textarea aria-label="Main composer" />
      {props.drawerMode !== null ? (
        <aside
          data-slot="plugin-right-drawer"
          data-mode={props.drawerMode}
          data-open={props.drawerOpen === false ? "false" : "true"}
        >
          <button type="button" aria-label="Drawer button">
            Inside Drawer
          </button>
        </aside>
      ) : null}
    </div>
  );
}

const renderOptions = { router: false } as const;

it("does not trigger thread.stop on Escape when PluginRightDrawer is open in sheet mode", async () => {
  const stops: string[] = [];
  await using screen = await render(<Harness drawerMode="sheet" stops={stops} />, renderOptions);

  await screen.getByLabelText("Main composer").click();
  await userEvent.keyboard("{Escape}");

  expect(stops).toEqual([]);
});

it("does not trigger thread.stop on Escape when focus is inside a docked PluginRightDrawer", async () => {
  const stops: string[] = [];
  await using screen = await render(<Harness drawerMode="dock" stops={stops} />, renderOptions);

  await screen.getByLabelText("Drawer button").click();
  await userEvent.keyboard("{Escape}");

  expect(stops).toEqual([]);
});

it("still triggers thread.stop on Escape from main chat when PluginRightDrawer is docked", async () => {
  const stops: string[] = [];
  await using screen = await render(<Harness drawerMode="dock" stops={stops} />, renderOptions);

  await screen.getByLabelText("Main composer").click();
  await userEvent.keyboard("{Escape}");

  expect(stops).toEqual(["stop"]);
});
