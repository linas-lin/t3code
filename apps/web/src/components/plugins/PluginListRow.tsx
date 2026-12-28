import { useGT } from "gt-react";
import {
  DownloadIcon,
  EllipsisIcon,
  InfoIcon,
  PowerIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import {
  hasPluginSettings,
  permissionLabel,
  pluginNeedsAttention,
  resolvePluginCapabilityBadges,
  resolvePluginErrors,
  resolvePluginSlots,
  slotLabel,
  type PluginHealth,
  type PluginHealthKind,
} from "./pluginPresentation";
import { PluginIcon } from "./pluginRuntime";
import { resolvePluginTabMeta, type PluginRuntimeEntry } from "./pluginStore";
import type { PluginRecordView } from "./pluginTypes";
import { isPluginWorkspaceBlocked } from "./pluginWorkspace";

const HEALTH_DOT_CLASS: Readonly<Record<Exclude<PluginHealthKind, "ok">, string>> = {
  error: "bg-destructive",
  warning: "bg-warning",
  loading: "bg-warning",
  disabled: "bg-muted-foreground/50",
};

function pluginHealthLabel(
  kind: Exclude<PluginHealthKind, "ok">,
  gt: ReturnType<typeof useGT>,
): string {
  switch (kind) {
    case "error":
      return gt`Load error`;
    case "warning":
      return gt`Needs attention`;
    case "loading":
      return gt`Loading`;
    case "disabled":
      return gt`Disabled`;
  }
}

/**
 * Marks plugins that are not simply running. Nothing is drawn for `ok`: the host only knows the plugin
 * loaded, and a green light would vouch for logins and connections it never checked.
 */
export function PluginHealthDot({ kind }: { readonly kind: PluginHealthKind }) {
  const gt = useGT();
  if (kind === "ok") return null;
  return (
    <span
      role="img"
      aria-label={pluginHealthLabel(kind, gt)}
      data-plugin-health={kind}
      className={cn("size-1.5 shrink-0 rounded-full", HEALTH_DOT_CLASS[kind])}
    />
  );
}

function DetailRow({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-1 break-all">{children}</dd>
    </>
  );
}

/** Technical facts about a plugin, folded away because day-to-day use never needs them. */
function PluginDetails({
  id,
  plugin,
  runtime,
}: {
  readonly id: string;
  readonly plugin: PluginRecordView;
  readonly runtime: PluginRuntimeEntry | undefined;
}) {
  const gt = useGT();
  const { manifest, source } = plugin;
  const errors = resolvePluginErrors(plugin, runtime);
  const permissions = manifest?.permissions ?? [];
  const slots = resolvePluginSlots(plugin, runtime);
  const capabilities = resolvePluginCapabilityBadges(manifest, gt);
  const location = source.kind === "git" ? source.url : source.path;
  const revision =
    source.kind === "git"
      ? [source.ref, source.commit?.slice(0, 8)].filter(Boolean).join(" · ")
      : null;
  return (
    <dl
      id={id}
      data-plugin-details={plugin.id}
      className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5 text-xs"
    >
      {errors.length > 0 ? (
        <DetailRow label={gt`Error`}>
          <span className="whitespace-pre-wrap font-mono text-destructive">
            {errors.join("\n")}
          </span>
        </DetailRow>
      ) : null}
      <DetailRow label={gt`Version`}>
        <span className="font-mono">
          {manifest?.version ? `${plugin.id} v${manifest.version}` : plugin.id}
        </span>
      </DetailRow>
      <DetailRow label={gt`Source`}>
        <Badge variant="outline" size="sm">
          {source.kind === "git" ? gt`Git` : gt`Dev Link`}
        </Badge>
        <span className="font-mono">
          {source.subpath ? `${location} / ${source.subpath}` : location}
        </span>
        {revision ? <span className="font-mono text-muted-foreground">{revision}</span> : null}
      </DetailRow>
      {plugin.backend.configured ? (
        <DetailRow label={gt`Background service`}>{plugin.backend.status}</DetailRow>
      ) : null}
      {permissions.length > 0 ? (
        <DetailRow label={gt`Permissions`}>
          {permissions.map((permission) => (
            <Badge key={permission} variant="outline" size="sm">
              <span className="font-mono">{permissionLabel(permission)}</span>
            </Badge>
          ))}
        </DetailRow>
      ) : null}
      {slots.length > 0 || capabilities.length > 0 ? (
        <DetailRow label={gt`Appears in`}>
          {slots.map((slot) => (
            <Badge key={slot} variant="outline" size="sm" data-plugin-slot-badge={slot}>
              {slotLabel(slot, gt)}
            </Badge>
          ))}
          {capabilities.map((capability) => (
            <Badge
              key={capability.id}
              variant="outline"
              size="sm"
              data-plugin-capability-badge={capability.id}
            >
              {capability.label}
            </Badge>
          ))}
        </DetailRow>
      ) : null}
    </dl>
  );
}

export function PluginListRow({
  plugin,
  runtime,
  health,
  busyAction,
  onSetEnabled,
  onReload,
  onUpdate,
  onOpen,
  onConfigure,
  onRequestUninstall,
}: {
  readonly plugin: PluginRecordView;
  readonly runtime: PluginRuntimeEntry | undefined;
  readonly health: PluginHealth;
  readonly busyAction: string | null;
  readonly onSetEnabled: (enabled: boolean) => void;
  readonly onReload: () => void;
  readonly onUpdate: (runBuild: boolean) => void;
  readonly onOpen: () => void;
  readonly onConfigure: () => void;
  readonly onRequestUninstall: () => void;
}) {
  const gt = useGT();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const name = plugin.manifest?.name ?? plugin.id;
  const busy = busyAction !== null;
  const attention = pluginNeedsAttention(health);
  const canOpen =
    plugin.enabled &&
    Boolean(runtime?.registration?.mainView || runtime?.registration?.rightDrawer);
  const canConfigure = hasPluginSettings(plugin, runtime);
  const hasBuild = Boolean(plugin.manifest?.build?.command?.length);

  return (
    <div data-plugin-card={plugin.id} className="px-3 py-2 sm:px-4">
      <div className="flex items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-foreground">
          <PluginIcon name={resolvePluginTabMeta(plugin, runtime).icon} className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h4 className="truncate text-sm font-medium text-foreground">{name}</h4>
            <PluginHealthDot kind={health.kind} />
          </div>
          <p
            className={cn(
              "text-xs break-words",
              attention ? "line-clamp-2" : "truncate",
              health.kind === "error"
                ? "text-destructive"
                : attention
                  ? "text-warning"
                  : "text-muted-foreground",
            )}
          >
            {health.message ?? plugin.manifest?.description}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {busy ? (
            <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              {busyAction === "reload"
                ? gt`Reloading...`
                : busyAction === "update"
                  ? gt`Updating...`
                  : null}
            </span>
          ) : null}
          {attention && !isPluginWorkspaceBlocked(plugin) ? (
            <Button size="xs" disabled={busy} data-plugin-retry={plugin.id} onClick={onReload}>
              {gt`Reload`}
            </Button>
          ) : null}
          {!plugin.enabled ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => onSetEnabled(true)}>
              {gt`Enable`}
            </Button>
          ) : null}
          {canOpen ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={onOpen}>
              {gt`Open`}
            </Button>
          ) : null}
          {canConfigure ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              data-plugin-configure-button={plugin.id}
              onClick={onConfigure}
            >
              {gt`Configure`}
            </Button>
          ) : null}
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={busy}
                  aria-label={gt`More actions for ${{ name }}`}
                  data-plugin-menu={plugin.id}
                >
                  <EllipsisIcon className="size-4" aria-hidden />
                </Button>
              }
            />
            <MenuPopup align="end">
              <MenuItem onClick={() => setDetailsOpen((open) => !open)}>
                <InfoIcon aria-hidden />
                <MenuItemLabel>{detailsOpen ? gt`Hide details` : gt`Show details`}</MenuItemLabel>
              </MenuItem>
              {plugin.enabled ? (
                <MenuItem onClick={onReload}>
                  <RefreshCwIcon aria-hidden />
                  <MenuItemLabel>{gt`Reload`}</MenuItemLabel>
                </MenuItem>
              ) : null}
              {plugin.source.kind === "git" ? (
                <>
                  <MenuItem onClick={() => onUpdate(hasBuild)}>
                    <DownloadIcon aria-hidden />
                    <MenuItemLabel>
                      {hasBuild ? gt`Pull update and rebuild` : gt`Pull update`}
                    </MenuItemLabel>
                  </MenuItem>
                  {hasBuild ? (
                    <MenuItem onClick={() => onUpdate(false)}>
                      <DownloadIcon aria-hidden />
                      <MenuItemLabel>{gt`Pull update without rebuilding`}</MenuItemLabel>
                    </MenuItem>
                  ) : null}
                </>
              ) : null}
              <MenuSeparator />
              {plugin.enabled ? (
                <MenuItem onClick={() => onSetEnabled(false)}>
                  <PowerIcon aria-hidden />
                  <MenuItemLabel>{gt`Disable`}</MenuItemLabel>
                </MenuItem>
              ) : null}
              <MenuItem variant="destructive" onClick={onRequestUninstall}>
                <Trash2Icon aria-hidden />
                <MenuItemLabel>{gt`Uninstall`}</MenuItemLabel>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>
      {detailsOpen ? <PluginDetails id={detailsId} plugin={plugin} runtime={runtime} /> : null}
    </div>
  );
}
