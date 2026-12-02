import { cn } from "~/lib/utils";
import type { AggregatedPluginNotificationItem } from "./pluginStore";
import type {
  PluginNotificationSummary,
  PluginNotificationTone,
  PluginTabBadgeStyle,
  PluginTabRuntimeStatus,
} from "./pluginTypes";

export function notificationBadgeToneClass(tone: PluginNotificationTone = "neutral"): string {
  switch (tone) {
    case "danger":
      return "border-destructive/35 bg-destructive/15 text-destructive";
    case "warning":
      return "border-warning/35 bg-warning/15 text-warning";
    case "info":
      return "border-info/35 bg-info/15 text-info";
    case "neutral":
      return "border-border/80 bg-muted text-muted-foreground";
  }
}

export function notificationDotToneClass(tone: PluginNotificationTone = "neutral"): string {
  switch (tone) {
    case "danger":
      return "bg-destructive";
    case "warning":
      return "bg-warning";
    case "info":
      return "bg-info";
    case "neutral":
      return "bg-muted-foreground";
  }
}

export function formatNotificationCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export function formatAggregatedNotificationSummary(
  items: ReadonlyArray<AggregatedPluginNotificationItem>,
): string | null {
  if (items.length === 0) return null;
  return items
    .map((item) => {
      if (item.summary) {
        return `${item.label}: ${item.summary}`;
      }
      if (item.count > 0) {
        return `${item.label}: ${item.count}`;
      }
      return item.label;
    })
    .join(" · ");
}

export function PluginNotificationIndicator({
  notification,
  badgeStyle = "count",
  dataSlot = "plugin-notification-indicator",
}: {
  readonly notification: PluginNotificationSummary | null | undefined;
  readonly badgeStyle?: PluginTabBadgeStyle | undefined;
  readonly dataSlot?: string | undefined;
}) {
  if (!notification || badgeStyle === "custom") return null;
  const count = Math.max(0, Math.floor(notification.count ?? 0));
  const tone = notification.tone ?? "neutral";
  const showDotOnly = badgeStyle === "dot" || (count === 0 && notification.dot === true);

  if (count > 0 && !showDotOnly) {
    return (
      <span
        data-slot={dataSlot}
        data-tone={tone}
        data-count={count}
        className={cn(
          "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-md border px-1 text-3xs leading-none font-medium tabular-nums",
          notificationBadgeToneClass(tone),
        )}
      >
        {formatNotificationCount(count)}
      </span>
    );
  }

  if (showDotOnly && (count > 0 || notification.dot === true)) {
    return (
      <span
        data-slot={dataSlot}
        data-tone={tone}
        data-dot="true"
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", notificationDotToneClass(tone))}
      />
    );
  }

  return null;
}

export function PluginStatusDot({ status }: { readonly status: PluginTabRuntimeStatus }) {
  if (status === "error") {
    return (
      <span
        data-slot="plugin-status-dot"
        data-status="error"
        aria-hidden
        className="size-1.5 shrink-0 rounded-full bg-destructive"
      />
    );
  }
  if (status === "loading") {
    return (
      <span
        data-slot="plugin-status-dot"
        data-status="loading"
        aria-hidden
        className="size-1.5 shrink-0 rounded-full bg-warning"
      />
    );
  }
  return null;
}
