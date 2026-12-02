import { useGT } from "gt-react";
import { SearchIcon, SettingsIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { cn } from "~/lib/utils";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { PluginNotificationIndicator } from "./pluginNotificationBadge";
import { PluginIcon } from "./pluginRuntime";
import { isTabEligiblePlugin, resolvePluginTabMeta, type PluginRuntimeEntry } from "./pluginStore";
import type { PluginNotificationSummary, PluginRecordView, PluginSearchItem } from "./pluginTypes";

export const PLUGIN_SEARCH_DEBOUNCE_MS = 150;
export const PLUGIN_SEARCH_TIMEOUT_MS = 1500;
const PLUGIN_SEARCH_LIMIT_PER_PLUGIN = 8;

export type PluginSearchScope = "all" | "current";

export interface PluginSearchGroupResult {
  readonly pluginId: string;
  readonly pluginLabel: string;
  readonly pluginIcon: string | undefined;
  readonly isTabPlugin: boolean;
  readonly status: "ok" | "timeout" | "error";
  readonly items: ReadonlyArray<PluginSearchItem>;
}

export interface PluginQuickSwitchMatch {
  readonly plugin: PluginRecordView;
  readonly label: string;
  readonly icon: string | undefined;
  readonly description: string | undefined;
  readonly notification: PluginNotificationSummary | null;
}

export interface PluginWorkspaceSearchResponse {
  readonly query: string;
  readonly pluginMatches: ReadonlyArray<PluginQuickSwitchMatch>;
  readonly groups: ReadonlyArray<PluginSearchGroupResult>;
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

export function matchPluginQuickSwitchEntries(options: {
  readonly orderedPlugins: ReadonlyArray<PluginRecordView>;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly query: string;
  readonly scope: PluginSearchScope;
  readonly activePluginId: string | null;
}): ReadonlyArray<PluginQuickSwitchMatch> {
  const { orderedPlugins, runtimeById, query, scope, activePluginId } = options;
  const trimmed = query.trim().toLowerCase();
  const candidates =
    scope === "current" && activePluginId !== null
      ? orderedPlugins.filter((plugin) => plugin.id === activePluginId)
      : orderedPlugins;

  const matches: PluginQuickSwitchMatch[] = [];
  for (const plugin of candidates) {
    const runtime = runtimeById[plugin.id];
    const meta = resolvePluginTabMeta(plugin, runtime);
    const description = plugin.manifest?.description;
    if (trimmed.length > 0) {
      const haystack =
        `${meta.label} ${plugin.id} ${plugin.manifest?.name ?? ""} ${description ?? ""}`.toLowerCase();
      if (!haystack.includes(trimmed)) continue;
    }
    matches.push({
      plugin,
      label: meta.label,
      icon: meta.icon,
      description,
      notification: runtime?.notification ?? null,
    });
  }
  return matches;
}

function orderSearchablePlugins(options: {
  readonly plugins: ReadonlyArray<PluginRecordView>;
  readonly orderedTabPlugins: ReadonlyArray<PluginRecordView>;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly scope: PluginSearchScope;
  readonly activePluginId: string | null;
}): ReadonlyArray<PluginRecordView> {
  const { plugins, orderedTabPlugins, runtimeById, scope, activePluginId } = options;
  const tabIds = new Set(orderedTabPlugins.map((plugin) => plugin.id));
  const nonTabEnabled = plugins.filter((plugin) => plugin.enabled && !tabIds.has(plugin.id));
  const combined = [...orderedTabPlugins, ...nonTabEnabled];

  const searchable = combined.filter((plugin) => {
    if (!plugin.enabled) return false;
    const runtime = runtimeById[plugin.id];
    return (
      runtime?.status === "loaded" && typeof runtime.registration?.search?.search === "function"
    );
  });

  if (scope === "current" && activePluginId !== null) {
    return searchable.filter((plugin) => plugin.id === activePluginId);
  }

  if (activePluginId === null) {
    return searchable;
  }

  const activeFirst: PluginRecordView[] = [];
  const rest: PluginRecordView[] = [];
  for (const plugin of searchable) {
    if (plugin.id === activePluginId) {
      activeFirst.push(plugin);
    } else {
      rest.push(plugin);
    }
  }
  return [...activeFirst, ...rest];
}

async function runSinglePluginSearch(options: {
  readonly plugin: PluginRecordView;
  readonly runtime: PluginRuntimeEntry;
  readonly query: string;
  readonly activePluginId: string | null;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly limit: number;
}): Promise<PluginSearchGroupResult> {
  const { plugin, runtime, query, activePluginId, signal, timeoutMs, limit } = options;
  const meta = resolvePluginTabMeta(plugin, runtime);
  const isTabPlugin = isTabEligiblePlugin(plugin, runtime);
  const searchRegistration = runtime.registration?.search;
  if (!searchRegistration) {
    return {
      pluginId: plugin.id,
      pluginLabel: meta.label,
      pluginIcon: meta.icon,
      isTabPlugin,
      status: "ok",
      items: [],
    };
  }

  const pluginController = new AbortController();
  const onParentAbort = () => pluginController.abort();
  if (signal.aborted) {
    pluginController.abort();
  } else {
    signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timerId = setTimeout(() => {
      timedOut = true;
      pluginController.abort();
      reject(new Error("Plugin search timed out"));
    }, timeoutMs);
  });

  try {
    const searchPromise = Promise.resolve().then(() =>
      searchRegistration.search(query, {
        signal: pluginController.signal,
        limit,
        activePluginId,
      }),
    );
    const rawItems = await Promise.race([searchPromise, timeoutPromise]);
    const safeItems = Array.isArray(rawItems) ? rawItems.slice(0, limit) : [];
    return {
      pluginId: plugin.id,
      pluginLabel: meta.label,
      pluginIcon: meta.icon,
      isTabPlugin,
      status: "ok",
      items: safeItems,
    };
  } catch {
    return {
      pluginId: plugin.id,
      pluginLabel: meta.label,
      pluginIcon: meta.icon,
      isTabPlugin,
      status: timedOut ? "timeout" : "error",
      items: [],
    };
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
    signal.removeEventListener("abort", onParentAbort);
  }
}

export async function executePluginWorkspaceSearch(options: {
  readonly query: string;
  readonly scope: PluginSearchScope;
  readonly plugins: ReadonlyArray<PluginRecordView>;
  readonly orderedTabPlugins: ReadonlyArray<PluginRecordView>;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly activePluginId: string | null;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number | undefined;
  readonly limitPerPlugin?: number | undefined;
}): Promise<PluginWorkspaceSearchResponse> {
  const {
    query,
    scope,
    plugins,
    orderedTabPlugins,
    runtimeById,
    activePluginId,
    signal,
    timeoutMs = PLUGIN_SEARCH_TIMEOUT_MS,
    limitPerPlugin = PLUGIN_SEARCH_LIMIT_PER_PLUGIN,
  } = options;

  const trimmed = query.trim();
  const pluginMatches = matchPluginQuickSwitchEntries({
    orderedPlugins: orderedTabPlugins,
    runtimeById,
    query: trimmed,
    scope,
    activePluginId,
  });

  if (signal.aborted) {
    return { query: trimmed, pluginMatches, groups: [] };
  }

  if (!trimmed) {
    if (scope !== "current" || activePluginId === null) {
      return { query: trimmed, pluginMatches, groups: [] };
    }
    const activeTargets = orderSearchablePlugins({
      plugins,
      orderedTabPlugins,
      runtimeById,
      scope: "current",
      activePluginId,
    });
    if (activeTargets.length === 0) {
      return { query: trimmed, pluginMatches, groups: [] };
    }
    const settled = await Promise.all(
      activeTargets.map((plugin) =>
        runSinglePluginSearch({
          plugin,
          runtime: runtimeById[plugin.id]!,
          query: "",
          activePluginId,
          signal,
          timeoutMs,
          limit: limitPerPlugin,
        }),
      ),
    );
    return {
      query: trimmed,
      pluginMatches,
      groups: settled.filter((group) => group.items.length > 0),
    };
  }

  const targets = orderSearchablePlugins({
    plugins,
    orderedTabPlugins,
    runtimeById,
    scope,
    activePluginId,
  });

  const settled = await Promise.all(
    targets.map((plugin) =>
      runSinglePluginSearch({
        plugin,
        runtime: runtimeById[plugin.id]!,
        query: trimmed,
        activePluginId,
        signal,
        timeoutMs,
        limit: limitPerPlugin,
      }),
    ),
  );

  return {
    query: trimmed,
    pluginMatches,
    groups: settled.filter((group) => group.items.length > 0),
  };
}

type SearchActionRow =
  | { readonly kind: "switch-plugin"; readonly key: string; readonly match: PluginQuickSwitchMatch }
  | { readonly kind: "open-settings"; readonly key: string }
  | {
      readonly kind: "search-item";
      readonly key: string;
      readonly pluginId: string;
      readonly isTabPlugin: boolean;
      readonly item: PluginSearchItem;
    };

export interface CtPluginsSearchBoxProps {
  readonly isWorkspaceActive: boolean;
  readonly plugins: ReadonlyArray<PluginRecordView>;
  readonly orderedTabPlugins: ReadonlyArray<PluginRecordView>;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly activePluginId: string | null;
  readonly onSelectPlugin: (pluginId: string) => void;
  readonly onOpenSettings: () => void;
}

export function CtPluginsSearchBox({
  isWorkspaceActive,
  plugins,
  orderedTabPlugins,
  runtimeById,
  activePluginId,
  onSelectPlugin,
  onOpenSettings,
}: CtPluginsSearchBoxProps) {
  const gt = useGT();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const searchSeqRef = useRef(0);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<PluginSearchScope>("all");
  const [resolvedSearch, setResolvedSearch] = useState<{
    readonly key: string;
    readonly response: PluginWorkspaceSearchResponse;
  } | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const effectiveScope: PluginSearchScope = activePluginId === null ? "all" : scope;
  const trimmedQuery = query.trim();
  const activePluginSearchable =
    activePluginId !== null &&
    plugins.some((plugin) => plugin.id === activePluginId && plugin.enabled) &&
    runtimeById[activePluginId]?.status === "loaded" &&
    typeof runtimeById[activePluginId]?.registration?.search?.search === "function";
  const searchablePluginIdsKey = plugins
    .filter(
      (plugin) =>
        plugin.enabled &&
        runtimeById[plugin.id]?.status === "loaded" &&
        typeof runtimeById[plugin.id]?.registration?.search?.search === "function",
    )
    .map((plugin) => plugin.id)
    .join(",");
  const currentSearchKey = !open
    ? null
    : trimmedQuery.length > 0
      ? `${effectiveScope}:${activePluginId ?? ""}:${trimmedQuery}:${searchablePluginIdsKey}`
      : activePluginSearchable
        ? `empty:${activePluginId}:${searchablePluginIdsKey}`
        : null;
  const response =
    currentSearchKey !== null && resolvedSearch?.key === currentSearchKey
      ? resolvedSearch.response
      : null;
  const searching = currentSearchKey !== null && response === null;
  const searchContextRef = useRef({
    plugins,
    orderedTabPlugins,
    runtimeById,
    activePluginId,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest workspace snapshot readable by debounced search without aborting in-flight queries on unrelated store updates
  useEffect(() => {
    searchContextRef.current = {
      plugins,
      orderedTabPlugins,
      runtimeById,
      activePluginId,
    };
  }, [plugins, orderedTabPlugins, runtimeById, activePluginId]);
  const isMac = isMacPlatform();
  const activeSearchPlaceholder =
    activePluginId !== null
      ? runtimeById[activePluginId]?.registration?.search?.placeholder
      : undefined;
  const inputPlaceholder =
    effectiveScope === "current" && activeSearchPlaceholder
      ? activeSearchPlaceholder
      : gt("Search plugins or switch...");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Cmd/Ctrl+K within the CT Plugins workspace to focus the plugin search box before the global command palette listener
  useEffect(() => {
    if (!isWorkspaceActive || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.defaultPrevented || event.isComposing) return;
      if (isCommandPaletteOpen() || isModelPickerOpen()) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]") !== null
      ) {
        return;
      }
      const modPressed = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!modPressed || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "k") return;

      event.preventDefault();
      event.stopPropagation();
      setOpen(true);
      const input = inputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isWorkspaceActive, isMac]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the plugin search dropdown when clicking outside
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!rootRef.current || !(event.target instanceof Node)) return;
      if (!rootRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [open]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces async plugin search queries and aborts superseded in-flight requests
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;

    if (currentSearchKey === null) {
      return;
    }

    const seq = ++searchSeqRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    const expectedKey = currentSearchKey;
    const isEmptyCandidateSearch = trimmedQuery.length === 0;

    const runSearch = () => {
      const ctx = searchContextRef.current;
      void executePluginWorkspaceSearch({
        query: trimmedQuery,
        scope: isEmptyCandidateSearch ? "current" : effectiveScope,
        plugins: ctx.plugins,
        orderedTabPlugins: ctx.orderedTabPlugins,
        runtimeById: ctx.runtimeById,
        activePluginId: ctx.activePluginId,
        signal: controller.signal,
      }).then((nextResponse) => {
        if (controller.signal.aborted || searchSeqRef.current !== seq) return;
        setResolvedSearch({ key: expectedKey, response: nextResponse });
        setHighlightedIndex(0);
      });
    };

    if (isEmptyCandidateSearch) {
      runSearch();
      return () => {
        controller.abort();
      };
    }

    const timer = setTimeout(runSearch, PLUGIN_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [currentSearchKey, trimmedQuery, effectiveScope]);

  const emptyQuickSwitchMatches =
    trimmedQuery.length === 0
      ? matchPluginQuickSwitchEntries({
          orderedPlugins: orderedTabPlugins,
          runtimeById,
          query: "",
          scope: "all",
          activePluginId,
        })
      : [];

  const activePluginMatches =
    trimmedQuery.length === 0 ? emptyQuickSwitchMatches : (response?.pluginMatches ?? []);
  const activeSearchGroups = response?.groups ?? [];

  const rows: SearchActionRow[] = [];
  if (trimmedQuery.length === 0) {
    for (const group of activeSearchGroups) {
      for (const item of group.items) {
        rows.push({
          kind: "search-item",
          key: `item:${group.pluginId}:${item.id}`,
          pluginId: group.pluginId,
          isTabPlugin: group.isTabPlugin,
          item,
        });
      }
    }
    for (const match of activePluginMatches) {
      rows.push({ kind: "switch-plugin", key: `switch:${match.plugin.id}`, match });
    }
    rows.push({ kind: "open-settings", key: "action:open-settings" });
  } else {
    for (const match of activePluginMatches) {
      rows.push({ kind: "switch-plugin", key: `switch:${match.plugin.id}`, match });
    }
    for (const group of activeSearchGroups) {
      for (const item of group.items) {
        rows.push({
          kind: "search-item",
          key: `item:${group.pluginId}:${item.id}`,
          pluginId: group.pluginId,
          isTabPlugin: group.isTabPlugin,
          item,
        });
      }
    }
  }

  const rowIndexByKey = new Map<string, number>();
  rows.forEach((row, index) => {
    rowIndexByKey.set(row.key, index);
  });

  const clampedHighlight =
    rows.length === 0 ? -1 : Math.max(0, Math.min(highlightedIndex, rows.length - 1));

  const closeSearch = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setOpen(false);
  };

  const executeRow = (row: SearchActionRow) => {
    closeSearch();
    setQuery("");
    if (row.kind === "open-settings") {
      onOpenSettings();
      return;
    }
    if (row.kind === "switch-plugin") {
      onSelectPlugin(row.match.plugin.id);
      return;
    }
    if (row.isTabPlugin) {
      onSelectPlugin(row.pluginId);
    }
    void Promise.resolve()
      .then(() => row.item.onSelect())
      .catch(() => {});
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (open) {
        closeSearch();
      } else if (query.length > 0) {
        setQuery("");
      }
      inputRef.current?.blur();
      return;
    }
    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      open &&
      activePluginId !== null
    ) {
      event.preventDefault();
      event.stopPropagation();
      setScope((prev) => (prev === "all" ? "current" : "all"));
      setHighlightedIndex(0);
      return;
    }
    if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      setOpen(true);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (rows.length > 0) {
        setHighlightedIndex((prev) => (prev + 1) % rows.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length > 0) {
        setHighlightedIndex((prev) => (prev - 1 + rows.length) % rows.length);
      }
      return;
    }
    if (event.key === "Enter" && open && clampedHighlight >= 0) {
      const target = rows[clampedHighlight];
      if (target) {
        event.preventDefault();
        executeRow(target);
      }
    }
  };

  const settingsRowIndex = rowIndexByKey.get("action:open-settings") ?? -1;

  const renderSearchGroup = (group: PluginSearchGroupResult) => (
    <div
      key={group.pluginId}
      data-slot="ct-plugins-search-group"
      data-plugin-id={group.pluginId}
      className="space-y-0.5"
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-3xs font-medium text-muted-foreground">
        <PluginIcon name={group.pluginIcon} className="size-3 shrink-0" />
        <span className="truncate">{group.pluginLabel}</span>
      </div>
      {group.items.map((item) => {
        const index = rowIndexByKey.get(`item:${group.pluginId}:${item.id}`) ?? -1;
        const isHighlighted = index === clampedHighlight;
        return (
          <button
            key={`${group.pluginId}:${item.id}`}
            type="button"
            role="option"
            aria-selected={isHighlighted}
            data-slot="ct-plugins-search-item"
            data-plugin-id={group.pluginId}
            data-item-id={item.id}
            onMouseEnter={() => setHighlightedIndex(index)}
            onClick={() =>
              executeRow({
                kind: "search-item",
                key: `item:${group.pluginId}:${item.id}`,
                pluginId: group.pluginId,
                isTabPlugin: group.isTabPlugin,
                item,
              })
            }
            className={cn(
              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
              isHighlighted ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
            )}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <PluginIcon
                name={item.icon ?? group.pluginIcon}
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{item.title}</span>
                {item.subtitle ? (
                  <span className="block truncate text-3xs text-muted-foreground">
                    {item.subtitle}
                  </span>
                ) : null}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {item.category ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                  {item.category}
                </span>
              ) : null}
              {item.badge ? (
                <span className="rounded border border-border/70 px-1.5 py-0.5 text-3xs text-foreground">
                  {item.badge}
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div
      ref={rootRef}
      data-slot="ct-plugins-search-box"
      className="relative min-w-[220px] flex-1 max-w-[460px] [-webkit-app-region:no-drag]"
    >
      <div
        className={cn(
          "flex h-7 items-center gap-1.5 rounded-md border bg-muted/40 px-2 text-xs transition-colors",
          open
            ? "border-ring bg-background shadow-xs"
            : "border-border/70 hover:border-border hover:bg-muted/60",
        )}
      >
        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-label={gt("Search CT Plugins")}
          data-slot="ct-plugins-search-input"
          value={query}
          placeholder={inputPlaceholder}
          onFocus={() => {
            setOpen(true);
            setHighlightedIndex(0);
          }}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setOpen(true);
            setHighlightedIndex(0);
          }}
          onKeyDown={handleInputKeyDown}
          className="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
        />
        {query.length > 0 ? (
          <button
            type="button"
            data-slot="ct-plugins-search-clear"
            aria-label={gt("Clear search")}
            onClick={() => {
              setQuery("");
              setHighlightedIndex(0);
              inputRef.current?.focus();
            }}
            className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-xs text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-3" aria-hidden />
          </button>
        ) : (
          <kbd className="pointer-events-none hidden shrink-0 rounded border border-border/70 bg-background/80 px-1 py-0.5 font-sans text-3xs leading-none text-muted-foreground sm:inline-block">
            {isMac ? "⌘K" : "Ctrl+K"}
          </kbd>
        )}
      </div>

      {open ? (
        <div
          role="listbox"
          data-slot="ct-plugins-search-popover"
          className="dropdown-glass absolute top-full right-0 left-0 z-[130] mt-1.5 flex max-h-[min(420px,70vh)] flex-col overflow-hidden rounded-lg border border-border/80 bg-popover text-popover-foreground shadow-lg"
        >
          {trimmedQuery.length > 0 || activePluginId !== null ? (
            <div
              data-slot="ct-plugins-search-scope-bar"
              className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5"
            >
              <div className="inline-flex items-center gap-1 rounded-md bg-muted/60 p-0.5 text-3xs">
                <button
                  type="button"
                  data-search-scope="all"
                  aria-pressed={effectiveScope === "all"}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setScope("all");
                    setHighlightedIndex(0);
                  }}
                  className={cn(
                    "cursor-pointer rounded-sm px-2 py-0.5 font-medium transition-colors",
                    effectiveScope === "all"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {gt("All plugins")}
                </button>
                {activePluginId !== null ? (
                  <button
                    type="button"
                    data-search-scope="current"
                    aria-pressed={effectiveScope === "current"}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setScope("current");
                      setHighlightedIndex(0);
                    }}
                    className={cn(
                      "cursor-pointer rounded-sm px-2 py-0.5 font-medium transition-colors",
                      effectiveScope === "current"
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {gt("Current plugin")}
                  </button>
                ) : null}
              </div>
              {searching ? (
                <span className="text-3xs text-muted-foreground">{gt("Searching...")}</span>
              ) : activePluginId !== null ? (
                <kbd className="pointer-events-none rounded border border-border/70 bg-background/80 px-1 py-0.5 font-sans text-3xs leading-none text-muted-foreground">
                  Tab
                </kbd>
              ) : null}
            </div>
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {trimmedQuery.length === 0 ? (
              <div className="space-y-1.5">
                {activeSearchGroups.length > 0 ? (
                  <div className="space-y-1">
                    {activeSearchGroups.map((group) => renderSearchGroup(group))}
                  </div>
                ) : null}

                {activePluginMatches.length > 0 ? (
                  <div
                    className={cn(
                      "space-y-0.5",
                      activeSearchGroups.length > 0 && "border-t border-border/50 pt-1",
                    )}
                  >
                    <div className="px-2 py-1 text-3xs font-medium text-muted-foreground">
                      {gt("Quick switch plugins")}
                    </div>
                    {activePluginMatches.map((match) => {
                      const index = rowIndexByKey.get(`switch:${match.plugin.id}`) ?? -1;
                      const isHighlighted = index === clampedHighlight;
                      const isCurrent = match.plugin.id === activePluginId;
                      return (
                        <button
                          key={match.plugin.id}
                          type="button"
                          role="option"
                          aria-selected={isHighlighted}
                          data-slot="ct-plugins-search-quick-switch"
                          data-plugin-id={match.plugin.id}
                          onMouseEnter={() => setHighlightedIndex(index)}
                          onClick={() =>
                            executeRow({
                              kind: "switch-plugin",
                              key: `switch:${match.plugin.id}`,
                              match,
                            })
                          }
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                            isHighlighted
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-accent/60",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <PluginIcon name={match.icon} className="size-3.5 shrink-0" />
                            <span className="truncate font-medium">{match.label}</span>
                            {match.notification?.summary ? (
                              <span className="truncate text-3xs text-muted-foreground">
                                {match.notification.summary}
                              </span>
                            ) : null}
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            <PluginNotificationIndicator notification={match.notification} />
                            {isCurrent ? (
                              <span className="text-3xs text-muted-foreground">{gt("Active")}</span>
                            ) : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                <div className="border-t border-border/50 pt-1">
                  <button
                    type="button"
                    role="option"
                    aria-selected={settingsRowIndex === clampedHighlight}
                    data-slot="ct-plugins-search-open-settings"
                    onMouseEnter={() => setHighlightedIndex(settingsRowIndex)}
                    onClick={() =>
                      executeRow({ kind: "open-settings", key: "action:open-settings" })
                    }
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                      settingsRowIndex === clampedHighlight
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <SettingsIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span>{gt("Open plugin settings")}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {activePluginMatches.length > 0 ? (
                  <div className="space-y-0.5">
                    <div className="px-2 py-1 text-3xs font-medium text-muted-foreground">
                      {gt("Plugins")}
                    </div>
                    {activePluginMatches.map((match) => {
                      const index = rowIndexByKey.get(`switch:${match.plugin.id}`) ?? -1;
                      const isHighlighted = index === clampedHighlight;
                      return (
                        <button
                          key={match.plugin.id}
                          type="button"
                          role="option"
                          aria-selected={isHighlighted}
                          data-slot="ct-plugins-search-quick-switch"
                          data-plugin-id={match.plugin.id}
                          onMouseEnter={() => setHighlightedIndex(index)}
                          onClick={() =>
                            executeRow({
                              kind: "switch-plugin",
                              key: `switch:${match.plugin.id}`,
                              match,
                            })
                          }
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                            isHighlighted
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-accent/60",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <PluginIcon name={match.icon} className="size-3.5 shrink-0" />
                            <span className="truncate font-medium">{match.label}</span>
                            {match.description ? (
                              <span className="truncate text-3xs text-muted-foreground">
                                {match.description}
                              </span>
                            ) : null}
                          </span>
                          <PluginNotificationIndicator notification={match.notification} />
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {activeSearchGroups.map((group) => renderSearchGroup(group))}

                {!searching && rows.length === 0 ? (
                  <div
                    data-slot="ct-plugins-search-empty"
                    className="px-3 py-6 text-center text-xs text-muted-foreground"
                  >
                    {gt("No matching results for {query}", { query: trimmedQuery })}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
