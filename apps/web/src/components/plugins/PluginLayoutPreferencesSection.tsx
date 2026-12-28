import { useGT } from "gt-react";
import { InfoIcon, KeyboardIcon, RotateCcwIcon } from "lucide-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  hasCustomPluginLayoutPreferences,
  type PluginLayoutCapabilities,
} from "./pluginPresentation";
import { resolvePluginSlotVisibility } from "./pluginStore";
import type {
  PluginPreferredContainer,
  PluginUserLayoutPreferences,
  PluginVisibilitySlot,
} from "./pluginTypes";

function preferredContainerLabel(
  container: PluginPreferredContainer,
  gt: ReturnType<typeof useGT>,
): string {
  switch (container) {
    case "auto":
      return gt`Auto`;
    case "mainView":
      return gt`Full page (mainView)`;
    case "rightDrawer":
      return gt`Right drawer`;
    case "modal":
      return gt`Quick modal`;
  }
}

function visibilitySlotCopy(
  slot: PluginVisibilitySlot,
  gt: ReturnType<typeof useGT>,
): { readonly label: string; readonly description: string } {
  switch (slot) {
    case "rightDrawer":
      return {
        label: gt`Right drawer`,
        description: gt`Allow this plugin to appear in the right-side drawer.`,
      };
    case "headerAction":
      return {
        label: gt`Header action`,
        description: gt`Show this plugin's quick action button in the chat header.`,
      };
    case "sidebarFooter":
      return {
        label: gt`Sidebar footer`,
        description: gt`Show this plugin's status widget in the sidebar footer.`,
      };
    case "sidebarUtility":
      return {
        label: gt`Sidebar utility icon`,
        description: gt`Show this plugin's icon button in the bottom-left sidebar utility bar.`,
      };
    case "composerAction":
      return {
        label: gt`Composer action`,
        description: gt`Show this plugin's shortcut action in the message composer.`,
      };
    case "threadPanel":
      return {
        label: gt`Thread panel`,
        description: gt`Show this plugin's status card and details in the thread sidebar.`,
      };
    case "threadBanner":
      return {
        label: gt`Thread banner`,
        description: gt`Show this plugin's banner strip above the thread composer.`,
      };
  }
}

export interface PluginLayoutPreferencesSectionProps {
  readonly pluginId: string;
  readonly capabilities: PluginLayoutCapabilities;
  readonly preferences: PluginUserLayoutPreferences | undefined;
  readonly shortcutLabel?: string | null | undefined;
  readonly onConfigureShortcut?: (() => void) | undefined;
  readonly onPreferredContainerChange: (container: PluginPreferredContainer) => void;
  readonly onSlotVisibilityChange: (slot: PluginVisibilitySlot, visible: boolean) => void;
  readonly onReset: () => void;
}

export function PluginLayoutPreferencesSection({
  pluginId,
  capabilities,
  preferences,
  shortcutLabel,
  onConfigureShortcut,
  onPreferredContainerChange,
  onSlotVisibilityChange,
  onReset,
}: PluginLayoutPreferencesSectionProps) {
  const gt = useGT();
  const preferredContainer: PluginPreferredContainer = preferences?.preferredContainer ?? "auto";
  const containerOptions: ReadonlyArray<PluginPreferredContainer> = [
    "auto",
    ...capabilities.availableContainers,
  ];
  const selectedContainer: PluginPreferredContainer =
    preferredContainer === "auto" || capabilities.availableContainers.includes(preferredContainer)
      ? preferredContainer
      : "auto";
  const hasCustomLayout = hasCustomPluginLayoutPreferences(preferences);

  if (!capabilities.hasLayoutOptions) {
    return null;
  }

  return (
    <div data-plugin-layout-section={pluginId} className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <h4 className="text-sm font-medium text-foreground">{gt`Layout & visibility`}</h4>
          {hasCustomLayout ? (
            <Badge variant="secondary" size="sm">
              {gt`Customized`}
            </Badge>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="ghost"
          disabled={!hasCustomLayout}
          data-plugin-layout-reset={pluginId}
          onClick={onReset}
        >
          <RotateCcwIcon className="size-3" aria-hidden />
          <span>{gt`Reset layout`}</span>
        </Button>
      </div>

      <div
        data-slot="plugin-layout-card"
        className="divide-y divide-border/60 rounded-xl border border-border/70 bg-muted/20"
      >
        {capabilities.canConfigureContainer ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
            <span className="text-xs font-medium text-foreground">{gt`Default view`}</span>
            <Select
              value={selectedContainer}
              onValueChange={(next) => {
                if (next) {
                  onPreferredContainerChange(next as PluginPreferredContainer);
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-52 shrink-0"
                aria-label={gt`Default view`}
                data-plugin-container-select={pluginId}
              >
                <SelectValue>{preferredContainerLabel(selectedContainer, gt)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {containerOptions.map((option) => (
                  <SelectItem key={option} value={option}>
                    {preferredContainerLabel(option, gt)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}

        {onConfigureShortcut ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
            <span className="text-xs font-medium text-foreground">{gt`Toggle shortcut`}</span>
            <div className="flex shrink-0 items-center gap-2">
              {!shortcutLabel ? (
                <span className="text-xs text-muted-foreground">{gt`Not set`}</span>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                data-plugin-shortcut-configure={pluginId}
                onClick={onConfigureShortcut}
              >
                <KeyboardIcon className="size-3" aria-hidden />
                <span>{shortcutLabel ? shortcutLabel : gt`Configure`}</span>
              </Button>
            </div>
          </div>
        ) : null}

        {capabilities.visibilitySlots.length > 0 ? (
          <>
            {capabilities.canConfigureContainer || onConfigureShortcut ? (
              <div className="bg-muted/30 px-3.5 py-1.5 text-3xs font-medium text-muted-foreground">
                {gt`Slot visibility`}
              </div>
            ) : null}
            {capabilities.visibilitySlots.map((slot) => {
              const copy = visibilitySlotCopy(slot, gt);
              const visible = resolvePluginSlotVisibility(preferences, slot);
              return (
                <div
                  key={slot}
                  data-plugin-visibility-slot={slot}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{copy.label}</span>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span
                            tabIndex={0}
                            aria-label={copy.description}
                            className="inline-flex cursor-help items-center text-muted-foreground/70 hover:text-muted-foreground"
                          >
                            <InfoIcon className="size-3" aria-hidden />
                          </span>
                        }
                      />
                      <TooltipPopup side="top">{copy.description}</TooltipPopup>
                    </Tooltip>
                  </div>
                  <Switch
                    size="sm"
                    checked={visible}
                    onCheckedChange={(checked) => onSlotVisibilityChange(slot, Boolean(checked))}
                    aria-label={gt`Show ${{ slot: copy.label }}`}
                  />
                </div>
              );
            })}
          </>
        ) : null}
      </div>
    </div>
  );
}
