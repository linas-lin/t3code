import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectEntry } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useProjects } from "~/state/entities";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { projectContentSearch, projectEnvironment } from "~/state/projects";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { usePluginStore } from "../../plugins/pluginStore";
import {
  basenameOfPath,
  buildAvailableRepoScopes,
  buildRepoScopeId,
  joinRepoSubpath,
  matchesPathFilter,
  normalizeRepoCwd,
  type PluginDiscoveredRepo,
  rankFileSearchHits,
  type RepoRootAnnotation,
} from "./repoScope.logic";
import type {
  ExplorerContentHit,
  ExplorerFileEntryHit,
  ExplorerFileMatchGroup,
  ExplorerRepoMatchGroup,
  ExplorerRepoScope,
} from "./types";
import { useCodeExplorerStore } from "./codeExplorerStore";

const CONTENT_SEARCH_PER_REPO_LIMIT = 150;
const FILE_SEARCH_PER_REPO_LIMIT = 80;
const SEARCH_DEBOUNCE_MS = 180;

interface ActivePluginRepoCollection {
  readonly boundWorkspaceRoot: string | null;
  readonly matchBoundWorkspace: boolean;
  readonly markers: ReadonlyArray<string>;
  readonly subdir: string;
  readonly originLabel?: string | undefined;
  readonly rootWarning?: string | undefined;
  readonly deprioritizeRoot: boolean;
}

interface SubdirRepoEntry {
  readonly name: string;
  readonly cwd: string;
}

function collectActivePluginCollections(
  plugins: ReadonlyArray<{
    readonly enabled: boolean;
    readonly manifest: {
      readonly contributes?:
        | {
            readonly codeExplorer?:
              | {
                  readonly repoCollections?:
                    | ReadonlyArray<{
                        readonly matchBoundWorkspace?: boolean | undefined;
                        readonly markers?: ReadonlyArray<string> | undefined;
                        readonly subdir: string;
                        readonly originLabel?: string | undefined;
                        readonly rootWarning?: string | undefined;
                        readonly deprioritizeRoot?: boolean | undefined;
                      }>
                    | undefined;
                }
              | undefined;
          }
        | undefined;
    } | null;
    readonly workspaceBinding?:
      | {
          readonly status: string;
          readonly root: string | null;
        }
      | null
      | undefined;
  }>,
): ReadonlyArray<ActivePluginRepoCollection> {
  const collectionsList: ActivePluginRepoCollection[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    const collections = plugin.manifest?.contributes?.codeExplorer?.repoCollections;
    if (!collections || collections.length === 0) continue;
    const boundRoot =
      plugin.workspaceBinding?.status === "bound" && plugin.workspaceBinding.root
        ? normalizeRepoCwd(plugin.workspaceBinding.root)
        : null;
    for (const col of collections) {
      collectionsList.push({
        boundWorkspaceRoot: boundRoot,
        matchBoundWorkspace: col.matchBoundWorkspace === true,
        markers: col.markers ?? [],
        subdir: col.subdir,
        ...(col.originLabel ? { originLabel: col.originLabel } : {}),
        ...(col.rootWarning ? { rootWarning: col.rootWarning } : {}),
        deprioritizeRoot: col.deprioritizeRoot === true,
      });
    }
  }
  return collectionsList;
}

function collectMatchedPluginRoots(
  activeCollections: ReadonlyArray<ActivePluginRepoCollection>,
  projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }>,
  localEnvironmentId: EnvironmentId | null,
  topLevelNamesByRoot: Readonly<Record<string, ReadonlyArray<string>>>,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly rootCwd: string;
  readonly collection: ActivePluginRepoCollection;
}> {
  const roots: Array<{
    readonly environmentId: EnvironmentId;
    readonly rootCwd: string;
    readonly collection: ActivePluginRepoCollection;
  }> = [];

  for (const col of activeCollections) {
    if (col.matchBoundWorkspace && col.boundWorkspaceRoot && localEnvironmentId) {
      const matchedProject = projects.find(
        (project) =>
          project.environmentId === localEnvironmentId &&
          normalizeRepoCwd(project.workspaceRoot) === col.boundWorkspaceRoot,
      );
      const environmentId = matchedProject?.environmentId ?? localEnvironmentId;
      roots.push({
        environmentId,
        rootCwd: col.boundWorkspaceRoot,
        collection: col,
      });
    }

    if (col.markers.length > 0) {
      for (const project of projects) {
        const rootCwd = normalizeRepoCwd(project.workspaceRoot);
        if (!rootCwd) continue;
        const rootKey = buildRepoScopeId(project.environmentId, rootCwd);
        const topLevelNames = topLevelNamesByRoot[rootKey];
        if (!topLevelNames) continue;
        const entrySet = new Set(topLevelNames);
        if (col.markers.every((marker) => entrySet.has(marker))) {
          roots.push({
            environmentId: project.environmentId,
            rootCwd,
            collection: col,
          });
        }
      }
    }
  }
  return roots;
}

/**
 * Discovers linked repositories declared by enabled plugins' `contributes.codeExplorer.repoCollections`
 * using `projects.listEntries`, and combines them with registered projects and user-added custom repositories.
 */
export function useAvailableRepoScopes(enabled: boolean): {
  readonly scopes: ReadonlyArray<ExplorerRepoScope>;
  readonly isDiscovering: boolean;
} {
  const projects = useProjects();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const plugins = usePluginStore((state) => state.plugins);
  const customRepos = useCodeExplorerStore((state) => state.customRepos);
  const runListEntries = useAtomQueryRunner(projectEnvironment.listEntries, {
    label: "code-explorer:discover-plugin-repos",
    reportFailure: false,
  });

  const [topLevelNamesByRoot, setTopLevelNamesByRoot] = useState<
    Readonly<Record<string, ReadonlyArray<string>>>
  >({});
  const [subdirEntriesByKey, setSubdirEntriesByKey] = useState<
    Readonly<Record<string, ReadonlyArray<SubdirRepoEntry>>>
  >({});
  const [discoveringCount, setDiscoveringCount] = useState(0);
  const completedRootsRef = useRef<Set<string>>(new Set());
  const completedSubdirsRef = useRef<Set<string>>(new Set());
  const prevEnabledRef = useRef(enabled);

  const activeCollections = collectActivePluginCollections(plugins);
  const matchedRoots = collectMatchedPluginRoots(
    activeCollections,
    projects,
    localEnvironmentId,
    topLevelNamesByRoot,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discovers plugin-configured repo collections only when enabled plugins declare repoCollections
  useEffect(() => {
    if (!enabled) {
      prevEnabledRef.current = false;
      return;
    }
    if (!prevEnabledRef.current) {
      completedRootsRef.current.clear();
      completedSubdirsRef.current.clear();
    }
    prevEnabledRef.current = true;
    const effectCollections = collectActivePluginCollections(plugins);
    if (effectCollections.length === 0) return;
    const needsMarkerChecks = effectCollections.some((col) => col.markers.length > 0);
    const effectMatchedRoots = collectMatchedPluginRoots(
      effectCollections,
      projects,
      localEnvironmentId,
      topLevelNamesByRoot,
    );

    const pendingProjectRoots = needsMarkerChecks
      ? projects.filter((project) => {
          const rootCwd = normalizeRepoCwd(project.workspaceRoot);
          if (!rootCwd) return false;
          const rootKey = buildRepoScopeId(project.environmentId, rootCwd);
          return !completedRootsRef.current.has(rootKey);
        })
      : [];

    const pendingSubdirScans: Array<{
      readonly scanKey: string;
      readonly environmentId: EnvironmentId;
      readonly rootCwd: string;
      readonly subdir: string;
    }> = [];
    const seenPendingSubdirs = new Set<string>();
    for (const match of effectMatchedRoots) {
      const scanKey = `${match.environmentId}::${match.rootCwd}::${match.collection.subdir}`;
      if (completedSubdirsRef.current.has(scanKey) || seenPendingSubdirs.has(scanKey)) continue;
      seenPendingSubdirs.add(scanKey);
      pendingSubdirScans.push({
        scanKey,
        environmentId: match.environmentId,
        rootCwd: match.rootCwd,
        subdir: match.collection.subdir,
      });
    }

    if (pendingProjectRoots.length === 0 && pendingSubdirScans.length === 0) {
      return;
    }

    const controller = new AbortController();
    let incremented = false;
    let decremented = false;
    const finishDiscovering = () => {
      if (incremented && !decremented) {
        decremented = true;
        setDiscoveringCount((count) => Math.max(0, count - 1));
      }
    };
    queueMicrotask(() => {
      if (!controller.signal.aborted && !decremented) {
        incremented = true;
        setDiscoveringCount((count) => count + 1);
      }
    });

    const rootPromises = pendingProjectRoots.map(async (project) => {
      const rootCwd = normalizeRepoCwd(project.workspaceRoot);
      const rootKey = buildRepoScopeId(project.environmentId, rootCwd);
      const result = await runListEntries(
        {
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot, directoryPath: "" },
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || result._tag !== "Success") return null;
      const names = result.value.entries.map((entry) => basenameOfPath(entry.path)).filter(Boolean);
      return { rootKey, names };
    });

    const subdirPromises = pendingSubdirScans.map(async (scan) => {
      const result = await runListEntries(
        {
          environmentId: scan.environmentId,
          input: { cwd: scan.rootCwd, directoryPath: scan.subdir },
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || result._tag !== "Success") return null;
      const entries: SubdirRepoEntry[] = [];
      for (const entry of result.value.entries) {
        if (entry.kind !== "directory") continue;
        const name = basenameOfPath(entry.path);
        if (!name || name.startsWith(".")) continue;
        entries.push({
          name,
          cwd: joinRepoSubpath(scan.rootCwd, entry.path),
        });
      }
      return { scanKey: scan.scanKey, entries };
    });

    void Promise.all([Promise.all(rootPromises), Promise.all(subdirPromises)])
      .then(([rootResults, subdirResults]) => {
        if (controller.signal.aborted) return;

        const validRoots = rootResults.filter(
          (item): item is NonNullable<typeof item> => item !== null,
        );
        if (validRoots.length > 0) {
          for (const item of validRoots) {
            completedRootsRef.current.add(item.rootKey);
          }
          setTopLevelNamesByRoot((current) => {
            const next = { ...current };
            for (const item of validRoots) {
              next[item.rootKey] = item.names;
            }
            return next;
          });
        }

        const validSubdirs = subdirResults.filter(
          (item): item is NonNullable<typeof item> => item !== null,
        );
        if (validSubdirs.length > 0) {
          for (const item of validSubdirs) {
            completedSubdirsRef.current.add(item.scanKey);
          }
          setSubdirEntriesByKey((current) => {
            const next = { ...current };
            for (const item of validSubdirs) {
              next[item.scanKey] = item.entries;
            }
            return next;
          });
        }
      })
      .finally(() => {
        finishDiscovering();
      });

    return () => {
      controller.abort();
      finishDiscovering();
    };
  }, [enabled, localEnvironmentId, plugins, projects, runListEntries, topLevelNamesByRoot]);

  const pluginRepos: PluginDiscoveredRepo[] = [];
  const rootAnnotations = new Map<string, RepoRootAnnotation>();
  for (const match of matchedRoots) {
    const scopeId = buildRepoScopeId(match.environmentId, match.rootCwd);
    if (match.collection.rootWarning || match.collection.deprioritizeRoot) {
      const existing = rootAnnotations.get(scopeId);
      const nextWarning = existing?.warning ?? match.collection.rootWarning;
      const nextDeprioritized = Boolean(
        existing?.deprioritized || match.collection.deprioritizeRoot,
      );
      rootAnnotations.set(scopeId, {
        ...(nextWarning ? { warning: nextWarning } : {}),
        ...(nextDeprioritized ? { deprioritized: true } : {}),
      });
    }

    const scanKey = `${match.environmentId}::${match.rootCwd}::${match.collection.subdir}`;
    const entries = subdirEntriesByKey[scanKey];
    if (!entries) continue;
    for (const entry of entries) {
      pluginRepos.push({
        environmentId: match.environmentId,
        name: entry.name,
        cwd: entry.cwd,
        ...(match.collection.originLabel ? { originLabel: match.collection.originLabel } : {}),
      });
    }
  }

  const scopes = buildAvailableRepoScopes({
    projects: projects.map((project) => ({
      environmentId: project.environmentId,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
    })),
    pluginRepos,
    customRepos,
    rootAnnotations,
  });

  return { scopes, isDiscovering: discoveringCount > 0 };
}

export function useMultiRepoContentSearch(input: {
  readonly enabled: boolean;
  readonly scopes: ReadonlyArray<ExplorerRepoScope>;
  readonly query: string;
  readonly pathFilter: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
  readonly triggerNonce: number;
}) {
  const runSearchContents = useAtomQueryRunner(projectContentSearch, {
    label: "code-explorer:search-contents",
    reportFailure: false,
  });

  const [state, setState] = useState<{
    readonly requestKey: string;
    readonly groups: ReadonlyArray<ExplorerRepoMatchGroup>;
    readonly totalHits: number;
    readonly error: string | null;
  }>({
    requestKey: "",
    groups: [],
    totalHits: 0,
    error: null,
  });

  const scopesKey = input.scopes.map((scope) => scope.id).join("|");
  const trimmedQuery = input.query.trim();
  const canSearch = input.enabled && input.scopes.length > 0 && trimmedQuery.length > 0;
  const activeRequestKey = canSearch
    ? `${scopesKey}::${input.query}::${input.caseSensitive ? 1 : 0}::${input.wholeWord ? 1 : 0}::${input.useRegex ? 1 : 0}::${input.triggerNonce}`
    : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs debounced multi-repository content search with cancellation
  useEffect(() => {
    if (!canSearch || !activeRequestKey) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void Promise.all(
        input.scopes.map(async (scope): Promise<ExplorerRepoMatchGroup | null> => {
          const result = await runSearchContents(
            {
              environmentId: scope.environmentId,
              input: {
                cwd: scope.cwd,
                query: input.query.slice(0, 256),
                limit: CONTENT_SEARCH_PER_REPO_LIMIT,
                caseSensitive: input.caseSensitive,
                wholeWord: input.wholeWord,
                useRegex: input.useRegex,
              },
            },
            { signal: controller.signal },
          );
          if (controller.signal.aborted || result._tag !== "Success") return null;

          const byFile = new Map<string, ExplorerContentHit[]>();
          for (const match of result.value.matches) {
            const list = byFile.get(match.path) ?? [];
            list.push({
              repoId: scope.id,
              repoName: scope.name,
              cwd: scope.cwd,
              environmentId: scope.environmentId,
              relativePath: match.path,
              lineNumber: match.lineNumber,
              lineContent: match.lineContent,
              matchRanges: match.matchRanges,
            });
            byFile.set(match.path, list);
          }

          const files: ExplorerFileMatchGroup[] = Array.from(byFile.entries()).map(
            ([relativePath, hits]) => ({
              key: `${scope.id}::${relativePath}`,
              repoId: scope.id,
              repoName: scope.name,
              cwd: scope.cwd,
              environmentId: scope.environmentId,
              relativePath,
              hits,
            }),
          );
          const totalHits = files.reduce((sum, file) => sum + file.hits.length, 0);
          if (totalHits === 0) return null;
          return {
            repoId: scope.id,
            repoName: scope.name,
            files,
            totalHits,
            truncated: result.value.truncated,
          };
        }),
      )
        .then((rawGroups) => {
          if (controller.signal.aborted) return;
          const groups = rawGroups.filter(
            (group): group is ExplorerRepoMatchGroup => group !== null,
          );
          const totalHits = groups.reduce((sum, group) => sum + group.totalHits, 0);
          setState({ requestKey: activeRequestKey, groups, totalHits, error: null });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setState({
            requestKey: activeRequestKey,
            groups: [],
            totalHits: 0,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    activeRequestKey,
    canSearch,
    input.caseSensitive,
    input.query,
    input.scopes,
    input.useRegex,
    input.wholeWord,
    runSearchContents,
  ]);

  const rawGroups = canSearch && state.requestKey === activeRequestKey ? state.groups : [];
  const filteredGroups: ExplorerRepoMatchGroup[] = [];
  let filteredTotalHits = 0;
  for (const group of rawGroups) {
    const files = group.files.filter((file) =>
      matchesPathFilter(file.relativePath, input.pathFilter),
    );
    if (files.length === 0) continue;
    const repoHits = files.reduce((sum, file) => sum + file.hits.length, 0);
    filteredTotalHits += repoHits;
    filteredGroups.push({
      ...group,
      files,
      totalHits: repoHits,
    });
  }

  return {
    groups: filteredGroups,
    totalHits: filteredTotalHits,
    isPending: canSearch && state.requestKey !== activeRequestKey,
    error: canSearch && state.requestKey === activeRequestKey ? state.error : null,
  };
}

export function useMultiRepoFileSearch(input: {
  readonly enabled: boolean;
  readonly scopes: ReadonlyArray<ExplorerRepoScope>;
  readonly query: string;
  readonly pathFilter: string;
}) {
  const runSearchEntries = useAtomQueryRunner(projectEnvironment.searchEntries, {
    label: "code-explorer:search-entries",
    reportFailure: false,
  });

  const [state, setState] = useState<{
    readonly requestKey: string;
    readonly files: ReadonlyArray<ExplorerFileEntryHit>;
  }>({ requestKey: "", files: [] });

  const scopesKey = input.scopes.map((scope) => scope.id).join("|");
  const trimmed = input.query.trim();
  const canSearch = input.enabled && input.scopes.length > 0;
  const activeRequestKey = canSearch ? `${scopesKey}::${trimmed}` : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs debounced multi-repository filename search with cancellation
  useEffect(() => {
    if (!canSearch || !activeRequestKey) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void Promise.all(
        input.scopes.map(async (scope) => {
          const result = await runSearchEntries(
            {
              environmentId: scope.environmentId,
              input: {
                cwd: scope.cwd,
                query: trimmed.slice(0, 256),
                limit: FILE_SEARCH_PER_REPO_LIMIT,
                kind: "file",
              },
            },
            { signal: controller.signal },
          );
          if (controller.signal.aborted || result._tag !== "Success") return [];
          return result.value.entries
            .filter((entry) => entry.kind === "file")
            .map((entry): ExplorerFileEntryHit => ({
              key: `${scope.id}::${entry.path}`,
              repoId: scope.id,
              repoName: scope.name,
              cwd: scope.cwd,
              environmentId: scope.environmentId,
              relativePath: entry.path,
              fileName: basenameOfPath(entry.path),
            }));
        }),
      ).then((batches) => {
        if (controller.signal.aborted) return;
        setState({ requestKey: activeRequestKey, files: rankFileSearchHits(batches, trimmed) });
      });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeRequestKey, canSearch, input.scopes, runSearchEntries, trimmed]);

  const rawFiles = canSearch && state.requestKey === activeRequestKey ? state.files : [];
  const filteredFiles = rawFiles.filter((file) =>
    matchesPathFilter(file.relativePath, input.pathFilter),
  );

  return {
    files: filteredFiles,
    isPending: canSearch && state.requestKey !== activeRequestKey,
  };
}

export function useRepoTreeSearch(input: {
  readonly enabled: boolean;
  readonly scope: ExplorerRepoScope | null;
  readonly query: string;
}) {
  const runSearchEntries = useAtomQueryRunner(projectEnvironment.searchEntries, {
    label: "code-explorer:tree-search",
    reportFailure: false,
  });

  const [state, setState] = useState<{
    readonly requestKey: string;
    readonly entries: ReadonlyArray<ProjectEntry>;
  }>({ requestKey: "", entries: [] });

  const trimmed = input.query.trim();
  const canSearch = input.enabled && Boolean(input.scope) && trimmed.length > 0;
  const activeRequestKey = canSearch && input.scope ? `${input.scope.id}::${trimmed}` : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs debounced tree entry search across files and directories
  useEffect(() => {
    if (!canSearch || !input.scope || !activeRequestKey) return;

    const controller = new AbortController();
    const scope = input.scope;
    const timer = window.setTimeout(() => {
      void runSearchEntries(
        {
          environmentId: scope.environmentId,
          input: {
            cwd: scope.cwd,
            query: trimmed.slice(0, 256),
            limit: 120,
          },
        },
        { signal: controller.signal },
      ).then((result) => {
        if (controller.signal.aborted) return;
        const entries = result._tag === "Success" ? result.value.entries : [];
        setState({ requestKey: activeRequestKey, entries });
      });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeRequestKey, canSearch, input.scope, runSearchEntries, trimmed]);

  return {
    entries: canSearch && state.requestKey === activeRequestKey ? state.entries : [],
    isPending: canSearch && state.requestKey !== activeRequestKey,
  };
}

export function useDirectoryLoader() {
  const runListEntries = useAtomQueryRunner(projectEnvironment.listEntries, {
    label: "code-explorer:tree-list",
    reportFailure: false,
  });

  const loadDirectory = useStableCallback(
    async (
      scope: ExplorerRepoScope,
      directoryPath: string,
    ): Promise<ReadonlyArray<ProjectEntry>> => {
      const result = await runListEntries({
        environmentId: scope.environmentId,
        input: {
          cwd: scope.cwd,
          directoryPath,
        },
      });
      if (result._tag !== "Success") return [];
      return result.value.entries.toSorted((left, right) => {
        if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
        return left.path.localeCompare(right.path, undefined, { sensitivity: "base" });
      });
    },
  );

  return { loadDirectory };
}
