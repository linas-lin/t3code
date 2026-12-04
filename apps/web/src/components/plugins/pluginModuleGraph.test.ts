import { describe, expect, it, vi } from "vite-plus/test";

import { createPluginModuleGraph, resolvePluginChunkPath } from "./pluginModuleGraph";

function makeHarness(files: Record<string, string>, entryPath = "dist/ui.mjs") {
  const sources = new Map<string, string>();
  const evaluated: string[] = [];
  let seq = 0;
  const fetchText = vi.fn(async (assetPath: string) => {
    const text = files[assetPath];
    if (text === undefined) throw new Error(`missing ${assetPath}`);
    return text;
  });
  const createModuleUrl = vi.fn((source: string) => {
    const url = `blob:test/${++seq}`;
    sources.set(url, source);
    return url;
  });
  const revokeModuleUrl = vi.fn();
  const importUrl = vi.fn(async (url: string) => {
    evaluated.push(url);
    return { url, source: sources.get(url) };
  });
  const graph = createPluginModuleGraph({
    pluginId: "demo",
    entryPath,
    fetchText,
    createModuleUrl,
    revokeModuleUrl,
    importUrl,
  });
  return { graph, sources, evaluated, fetchText, createModuleUrl, revokeModuleUrl, importUrl };
}

type ChunkImportGlobal = (graphKey: string, assetPath: string) => Promise<unknown>;

function chunkImport(): ChunkImportGlobal {
  const value = (globalThis as unknown as Record<string, unknown>)["__CT_PLUGIN_IMPORT_CHUNK__"];
  if (typeof value !== "function") throw new Error("chunk import global is not installed");
  return value as ChunkImportGlobal;
}

describe("resolvePluginChunkPath", () => {
  it("resolves sibling and parent paths relative to the importer", () => {
    expect(resolvePluginChunkPath("dist/ui.mjs", "./ui-store-abc.mjs")).toBe(
      "dist/ui-store-abc.mjs",
    );
    expect(resolvePluginChunkPath("dist/chunks/a.mjs", "../ui.mjs")).toBe("dist/ui.mjs");
  });
});

describe("createPluginModuleGraph", () => {
  it("imports a single-file entry unchanged", async () => {
    const source = 'const x = "from \\"./nope\\""; export default { activate() {} };';
    const { graph, fetchText, createModuleUrl } = makeHarness({});
    const result = (await graph.importEntry(source)) as { source: string };
    expect(result.source).toBe(source);
    expect(fetchText).not.toHaveBeenCalled();
    expect(createModuleUrl).toHaveBeenCalledTimes(1);
  });

  it("links static chunks and loads dynamic chunks on first use", async () => {
    const { graph, sources, fetchText, revokeModuleUrl } = makeHarness({
      "dist/ui-store-1.mjs": "export const store = 1;",
      "dist/ui-MainView-2.mjs":
        'import { store } from "./ui-store-1.mjs";\nimport { a } from "./ui.mjs";\nexport const MainView = store;',
    });
    const entry = [
      'import { store as s } from "./ui-store-1.mjs";',
      'import "react";',
      'const lazy = () => import("./ui-MainView-2.mjs");',
      "export default { activate() {} };",
    ].join("\n");

    const loaded = (await graph.importEntry(entry)) as { url: string; source: string };
    expect(fetchText.mock.calls.map(([path]) => path)).toEqual(["dist/ui-store-1.mjs"]);
    const storeUrl = [...sources.entries()].find(([, text]) => text.includes("store = 1"))?.[0];
    expect(loaded.source).toContain(`from "${storeUrl}"`);
    expect(loaded.source).toContain('import "react"');
    expect(loaded.source).toMatch(
      /globalThis\.__CT_PLUGIN_IMPORT_CHUNK__\("demo#\d+", "dist\/ui-MainView-2\.mjs"\)/,
    );

    const graphKey = /"(demo#\d+)"/.exec(loaded.source)?.[1] ?? "";
    const chunk = (await chunkImport()(graphKey, "dist/ui-MainView-2.mjs")) as { source: string };
    expect(chunk.source).toContain(`from "${storeUrl}"`);
    expect(chunk.source).toContain(`from "${loaded.url}"`);
    expect(fetchText).toHaveBeenCalledTimes(2);

    graph.dispose();
    expect(revokeModuleUrl).toHaveBeenCalledTimes(3);
    await expect(chunkImport()(graphKey, "dist/ui-MainView-2.mjs")).rejects.toThrow(/after unload/);
  });

  it("rejects static import cycles instead of hanging", async () => {
    const { graph, importUrl } = makeHarness({
      "dist/a.mjs": 'import "./b.mjs";',
      "dist/b.mjs": 'import "./a.mjs";',
    });
    importUrl.mockRejectedValueOnce(new TypeError("Failed to resolve module specifier"));
    await expect(graph.importEntry('import "./a.mjs";')).rejects.toThrow(/static import cycle/);
  });

  it.each(["./dist/ui.mjs", "dist/ui.mjs"])(
    "reuses the entry when a lazy chunk imports it back (entry %s)",
    async (entryPath) => {
      const { graph, fetchText, createModuleUrl } = makeHarness(
        { "dist/ui-MainView-2.mjs": 'import { a } from "./ui.mjs";\nexport const MainView = a;' },
        entryPath,
      );
      const entry = 'export const a = 1; export const lazy = () => import("./ui-MainView-2.mjs");';
      const loaded = (await graph.importEntry(entry)) as { url: string; source: string };
      const graphKey = /"(demo#\d+)"/.exec(loaded.source)?.[1] ?? "";
      const chunk = (await chunkImport()(graphKey, "dist/ui-MainView-2.mjs")) as {
        source: string;
      };
      expect(chunk.source).toContain(`from "${loaded.url}"`);
      expect(fetchText.mock.calls.map(([path]) => path)).toEqual(["dist/ui-MainView-2.mjs"]);
      expect(createModuleUrl).toHaveBeenCalledTimes(2);
    },
  );

  it("falls back to the original entry when strings or comments look like relative imports", async () => {
    const source = [
      'const a = "import x from \\"./missing.js\\"";',
      "/* see: import y from './missing.js' */",
      "const doc = `",
      'import z from "./missing.js";',
      "`;",
      "export default { activate() {} };",
    ].join("\n");
    const { graph, fetchText } = makeHarness({});
    const result = (await graph.importEntry(source)) as { source: string };
    expect(fetchText).toHaveBeenCalledWith("dist/missing.js");
    expect(result.source).toBe(source);
  });

  it("falls back to the original entry when the rewritten entry fails to parse", async () => {
    const { graph, importUrl } = makeHarness({});
    importUrl.mockRejectedValueOnce(new SyntaxError("Unexpected identifier"));
    const source = 'const s = "import(\\"./x.js\\")"; export default {};';
    const result = (await graph.importEntry(source)) as { source: string };
    expect(importUrl).toHaveBeenCalledTimes(2);
    expect(result.source).toBe(source);
  });

  it("reports the rewrite error when the original entry cannot load either", async () => {
    const { graph, importUrl } = makeHarness({});
    importUrl.mockRejectedValueOnce(new TypeError("Failed to resolve module specifier"));
    await expect(graph.importEntry('import "./missing.mjs";')).rejects.toThrow(
      "missing dist/missing.mjs",
    );
  });

  it("keeps dynamic rewrites valid inside string literals of the other quote", async () => {
    const { graph } = makeHarness({});
    const loaded = (await graph.importEntry(`const s = "lazy: import('./ui-x.mjs')";`)) as {
      source: string;
    };
    expect(loaded.source).toMatch(
      /^const s = "lazy: globalThis\.__CT_PLUGIN_IMPORT_CHUNK__\('demo#\d+', 'dist\/ui-x\.mjs'\)";$/,
    );
  });

  it("rejects static cycles between concurrently loaded chunks instead of hanging", async () => {
    const { graph } = makeHarness({
      "dist/a.mjs": 'import "./b.mjs";',
      "dist/b.mjs": 'import "./a.mjs";',
    });
    const loaded = (await graph.importEntry(
      'export const a = () => import("./a.mjs"); export const b = () => import("./b.mjs");',
    )) as { source: string };
    const graphKey = /"(demo#\d+)"/.exec(loaded.source)?.[1] ?? "";
    const results = await Promise.allSettled([
      chunkImport()(graphKey, "dist/a.mjs"),
      chunkImport()(graphKey, "dist/b.mjs"),
    ]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect(String((result as PromiseRejectedResult).reason)).toMatch(/static import cycle/);
    }
  });

  it("retries a chunk whose fetch failed", async () => {
    const { graph, fetchText } = makeHarness({});
    fetchText.mockRejectedValueOnce(new Error("offline"));
    const entry = 'const lazy = () => import("./ui-late.mjs"); export default {};';
    const loaded = (await graph.importEntry(entry)) as { source: string };
    const graphKey = /"(demo#\d+)"/.exec(loaded.source)?.[1] ?? "";
    await expect(chunkImport()(graphKey, "dist/ui-late.mjs")).rejects.toThrow("offline");
    fetchText.mockResolvedValueOnce("export const late = true;");
    await expect(chunkImport()(graphKey, "dist/ui-late.mjs")).resolves.toMatchObject({
      source: "export const late = true;",
    });
  });
});
