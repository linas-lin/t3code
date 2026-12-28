import { useGT } from "gt-react";
import { DownloadIcon, FolderTreeIcon, XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Spinner } from "../ui/spinner";
import {
  permissionLabel,
  resolveManifestSlots,
  resolvePluginCapabilityBadges,
  slotLabel,
} from "./pluginPresentation";
import type { PluginInspectResult } from "./pluginTypes";

export type PluginInspectCollectionResult = Extract<PluginInspectResult, { kind: "collection" }>;

export function getDefaultCollectionSelection(
  collection: PluginInspectCollectionResult,
): Set<string> {
  return new Set(
    collection.plugins
      .filter((item) => !item.installed && item.manifest !== null)
      .map((item) => item.path),
  );
}

export function PluginCollectionPicker({
  collection,
  selectedSubpaths,
  installing,
  onToggleSubpath,
  onSelectAll,
  onClearSelection,
  onInstallSelected,
  onDismiss,
}: {
  readonly collection: PluginInspectCollectionResult;
  readonly selectedSubpaths: ReadonlySet<string>;
  readonly installing: boolean;
  readonly onToggleSubpath: (subpath: string, checked: boolean) => void;
  readonly onSelectAll: () => void;
  readonly onClearSelection: () => void;
  readonly onInstallSelected: () => void;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const installableItems = collection.plugins.filter(
    (item) => !item.installed && item.manifest !== null,
  );
  const selectedCount = installableItems.filter((item) => selectedSubpaths.has(item.path)).length;
  const allSelected = installableItems.length > 0 && selectedCount === installableItems.length;

  return (
    <div
      data-plugin-collection-picker={collection.source}
      className="mt-1 space-y-3 rounded-xl border border-border/80 bg-muted/25 p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-foreground">{collection.name}</span>
            <Badge variant="secondary" size="sm">
              {gt`${{ count: collection.plugins.length }} plugins`}
            </Badge>
            {collection.hasSetupCommand ? (
              <Badge variant="outline" size="sm">
                {gt`Includes setup script`}
              </Badge>
            ) : null}
          </div>
          {collection.description ? (
            <p className="text-xs text-muted-foreground">{collection.description}</p>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {installableItems.length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={installing}
              onClick={allSelected ? onClearSelection : onSelectAll}
            >
              <span>{allSelected ? gt`Clear selection` : gt`Select all`}</span>
            </Button>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={installing}
            aria-label={gt`Dismiss plugin selection`}
            onClick={onDismiss}
          >
            <XIcon className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>

      <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/80">
        {collection.plugins.map((item) => {
          const disabled = installing || item.installed || item.manifest === null;
          const checked = !disabled && selectedSubpaths.has(item.path);
          const displayName = item.manifest?.name ?? item.id;
          const permissions = item.manifest?.permissions ?? [];
          const manifestSlots = resolveManifestSlots(item.manifest);
          const capabilityBadges = resolvePluginCapabilityBadges(item.manifest, gt);
          return (
            <label
              key={`${item.id}:${item.path}`}
              className={cn(
                "flex items-start gap-2.5 px-3 py-2.5 text-xs",
                disabled ? "cursor-default opacity-75" : "cursor-pointer hover:bg-muted/30",
              )}
            >
              <Checkbox
                className="mt-0.5"
                checked={item.installed ? true : checked}
                disabled={disabled}
                onCheckedChange={(next) => onToggleSubpath(item.path, Boolean(next))}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{displayName}</span>
                  {item.manifest?.version ? (
                    <Badge variant="outline" size="sm">
                      <span className="font-mono">v{item.manifest.version}</span>
                    </Badge>
                  ) : null}
                  <Badge variant="secondary" size="sm">
                    <span className="font-mono">{item.id}</span>
                  </Badge>
                  {item.installed ? (
                    <Badge variant="success" size="sm">
                      {gt`Installed`}
                    </Badge>
                  ) : null}
                  {item.manifestError ? (
                    <Badge variant="error" size="sm">
                      {gt`Invalid manifest`}
                    </Badge>
                  ) : null}
                </div>
                <div className="inline-flex items-center gap-1 font-mono text-3xs text-muted-foreground">
                  <FolderTreeIcon className="size-3 shrink-0" aria-hidden />
                  <span>{item.path}</span>
                </div>
                {item.manifest?.description ? (
                  <p className="text-xs leading-normal text-muted-foreground">
                    {item.manifest.description}
                  </p>
                ) : null}
                {item.manifestError ? (
                  <p className="font-mono text-3xs text-destructive break-words">
                    {item.manifestError}
                  </p>
                ) : null}
                {permissions.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {permissions.map((permission) => (
                      <Badge key={permission} variant="outline" size="sm">
                        <span className="font-mono">{permissionLabel(permission)}</span>
                      </Badge>
                    ))}
                  </div>
                ) : null}
                {manifestSlots.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {manifestSlots.map((slot) => (
                      <Badge key={slot} variant="secondary" size="sm">
                        <span>{slotLabel(slot, gt)}</span>
                      </Badge>
                    ))}
                  </div>
                ) : null}
                {capabilityBadges.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {capabilityBadges.map((cap) => (
                      <Badge
                        key={cap.id}
                        variant="secondary"
                        size="sm"
                        data-plugin-capability-badge={cap.id}
                      >
                        <span>{cap.label}</span>
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>
            </label>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-3xs text-muted-foreground">
          {installableItems.length === 0
            ? gt`All valid plugins in this repository are already installed.`
            : gt`${{ selected: selectedCount }} of ${{ total: installableItems.length }} available selected`}
        </span>
        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" disabled={installing} onClick={onDismiss}>
            <span>{gt`Cancel`}</span>
          </Button>
          <Button
            size="xs"
            disabled={installing || selectedCount === 0}
            onClick={onInstallSelected}
          >
            {installing ? (
              <Spinner className="size-3" />
            ) : (
              <DownloadIcon className="size-3" aria-hidden />
            )}
            <span>
              {installing ? gt`Installing...` : gt`Install selected (${{ count: selectedCount }})`}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}
