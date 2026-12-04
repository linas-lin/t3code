// Plugin assets need auth headers, so modules load from blob URLs, which cannot resolve `./chunk.mjs`.
// Relative static imports are rewritten to the dependency's blob URL, dynamic ones to a global lazy loader.
// Input is assumed to be Rollup/rolldown ES output (imports are top-level statements), so a regex scan is
// enough; an entry whose rewrite fails falls back to a plain blob import of its original source.

const CHUNK_IMPORT_GLOBAL = "__CT_PLUGIN_IMPORT_CHUNK__";

// Only `./` or `../` paths to `.js` / `.mjs` files count as chunk references; bare and absolute specifiers
// stay as-is. Static imports must start a statement (line start, or after `;`, `}` or a block comment).
const STATIC_SPECIFIER =
  /((?:^|[;}]|\*\/)\s*(?:(?:import|export)\b[^;"'`]*?\bfrom\s*|import\s*))(["'])(\.{1,2}\/[^"'\s]+?\.m?js)\2/gm;
const DYNAMIC_SPECIFIER = /\bimport\s*\(\s*(["'])(\.{1,2}\/[^"'\s]+?\.m?js)\1\s*\)/g;

type ChunkImporter = (assetPath: string) => Promise<unknown>;

const graphRegistry = new Map<string, ChunkImporter>();
let graphSeq = 0;

function ensureChunkImportGlobal(): void {
  const target = globalThis as unknown as Record<string, unknown>;
  if (typeof target[CHUNK_IMPORT_GLOBAL] === "function") return;
  Object.defineProperty(target, CHUNK_IMPORT_GLOBAL, {
    value: (graphKey: string, assetPath: string): Promise<unknown> => {
      const importChunk = graphRegistry.get(graphKey);
      if (!importChunk) {
        return Promise.reject(new Error(`Plugin chunk "${assetPath}" requested after unload.`));
      }
      return importChunk(assetPath);
    },
    configurable: true,
    writable: false,
    enumerable: false,
  });
}

export function resolvePluginChunkPath(importerPath: string, specifier: string): string {
  const base = new URL(`http://ct-plugin.invalid/${importerPath.replace(/^\/+/, "")}`);
  const resolved = new URL(specifier, base);
  return decodeURIComponent(resolved.pathname.replace(/^\/+/, ""));
}

// Reuses the original quote so a match inside a string literal of the other quote stays valid syntax.
function quoteWith(quote: string, value: string): string {
  return `${quote}${value.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`)}${quote}`;
}

function isSyntaxError(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "SyntaxError")
  );
}

export interface PluginModuleGraphOptions {
  readonly pluginId: string;
  /** Manifest `ui.entry`, relative to the plugin root. */
  readonly entryPath: string;
  readonly fetchText: (assetPath: string) => Promise<string>;
  readonly importUrl?: (url: string) => Promise<unknown>;
  readonly createModuleUrl?: (source: string) => string;
  readonly revokeModuleUrl?: (url: string) => void;
}

export interface PluginModuleGraph {
  readonly importEntry: (entrySource: string) => Promise<unknown>;
  /** Revokes every blob URL and rejects later chunk imports. */
  readonly dispose: () => void;
}

function defaultCreateModuleUrl(source: string): string {
  if (
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    throw new Error("Blob URL dynamic import is unavailable in this environment.");
  }
  return URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
}

export function createPluginModuleGraph(options: PluginModuleGraphOptions): PluginModuleGraph {
  const importUrl = options.importUrl ?? ((url: string) => import(/* @vite-ignore */ url));
  const createModuleUrl = options.createModuleUrl ?? defaultCreateModuleUrl;
  const revokeModuleUrl = options.revokeModuleUrl ?? ((url: string) => URL.revokeObjectURL(url));
  const graphKey = `${options.pluginId}#${++graphSeq}`;
  // `./dist/ui.mjs` and a chunk's `../ui.mjs` must share one cache key, or the entry evaluates twice.
  const entryPath = resolvePluginChunkPath("", options.entryPath);
  // Keyed by plugin-relative path so a chunk importing the entry or a shared chunk reuses the evaluated module.
  const moduleUrls = new Map<string, Promise<string>>();
  // Static deps load one at a time, so each pending module waits on at most one other; following this chain
  // finds cycles across concurrent loads, not just within one call stack.
  const waitingOn = new Map<string, string>();
  const createdUrls: string[] = [];
  let disposed = false;

  const trackUrl = (source: string) => {
    const url = createModuleUrl(source);
    createdUrls.push(url);
    return url;
  };

  const findCycle = (modulePath: string, depPath: string): string[] | null => {
    const chain = [modulePath];
    for (let current: string | undefined = depPath; current; current = waitingOn.get(current)) {
      chain.push(current);
      if (current === modulePath) return chain;
    }
    return null;
  };

  const awaitDependency = async (modulePath: string, depPath: string): Promise<string> => {
    const cycle = findCycle(modulePath, depPath);
    if (cycle) {
      throw new Error(
        `Plugin "${options.pluginId}" has a static import cycle: ${cycle.join(" -> ")}`,
      );
    }
    waitingOn.set(modulePath, depPath);
    try {
      return await loadModuleUrl(depPath, undefined);
    } finally {
      waitingOn.delete(modulePath);
    }
  };

  const rewrite = async (source: string, modulePath: string) => {
    const staticUrls = new Map<string, string>();
    for (const match of source.matchAll(STATIC_SPECIFIER)) {
      const specifier = match[3]!;
      if (staticUrls.has(specifier)) continue;
      const depPath = resolvePluginChunkPath(modulePath, specifier);
      staticUrls.set(specifier, await awaitDependency(modulePath, depPath));
    }
    return source
      .replace(STATIC_SPECIFIER, (_match, prefix: string, quote: string, specifier: string) => {
        return `${prefix}${quote}${staticUrls.get(specifier)}${quote}`;
      })
      .replace(DYNAMIC_SPECIFIER, (_match, quote: string, specifier: string) => {
        const chunkPath = resolvePluginChunkPath(modulePath, specifier);
        return `globalThis.${CHUNK_IMPORT_GLOBAL}(${quoteWith(quote, graphKey)}, ${quoteWith(quote, chunkPath)})`;
      });
  };

  const loadModuleUrl = (modulePath: string, knownSource: string | undefined): Promise<string> => {
    const cached = moduleUrls.get(modulePath);
    if (cached) return cached;
    const pending = (async () => {
      const source = knownSource ?? (await options.fetchText(modulePath));
      const rewritten = await rewrite(source, modulePath);
      if (disposed) throw new Error(`Plugin "${options.pluginId}" was unloaded.`);
      return trackUrl(rewritten);
    })();
    moduleUrls.set(modulePath, pending);
    pending.catch(() => {
      if (moduleUrls.get(modulePath) === pending) moduleUrls.delete(modulePath);
    });
    return pending;
  };

  // Nothing has evaluated when rewriting or linking fails, so the pre-chunk behavior is a safe retry; it keeps
  // single-file plugins working when strings or comments look like relative imports.
  const importEntryAsIs = async (entrySource: string, originalError: unknown) => {
    if (disposed) throw originalError;
    const url = trackUrl(entrySource);
    try {
      const loaded = await importUrl(url);
      moduleUrls.set(entryPath, Promise.resolve(url));
      return loaded;
    } catch {
      throw originalError;
    }
  };

  const importChunk: ChunkImporter = async (assetPath) =>
    importUrl(await loadModuleUrl(assetPath, undefined));

  ensureChunkImportGlobal();
  graphRegistry.set(graphKey, importChunk);

  return {
    importEntry: async (entrySource) => {
      let entryUrl: string;
      try {
        entryUrl = await loadModuleUrl(entryPath, entrySource);
      } catch (error) {
        return importEntryAsIs(entrySource, error);
      }
      try {
        return await importUrl(entryUrl);
      } catch (error) {
        if (!isSyntaxError(error)) throw error;
        return importEntryAsIs(entrySource, error);
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      graphRegistry.delete(graphKey);
      for (const url of createdUrls.splice(0)) {
        try {
          revokeModuleUrl(url);
        } catch {
          // Ignore revoke failures for already-released URLs.
        }
      }
      moduleUrls.clear();
      waitingOn.clear();
    },
  };
}
