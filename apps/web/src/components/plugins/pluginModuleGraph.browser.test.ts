import { describe, expect, it } from "vite-plus/test";

import { createPluginModuleGraph } from "./pluginModuleGraph";

describe("createPluginModuleGraph in a real browser", () => {
  it("evaluates shared chunks once and lets lazy chunks import the entry", async () => {
    const files: Record<string, string> = {
      "dist/ui-store-a1.mjs": [
        "globalThis.__ctGraphStoreEvals = (globalThis.__ctGraphStoreEvals ?? 0) + 1;",
        "export const state = { count: 0 };",
      ].join("\n"),
      "dist/ui-MainView-b2.mjs": [
        'import { state } from "./ui-store-a1.mjs";',
        'import { entryName } from "./ui.mjs";',
        "export function MainView() { state.count += 1; return `${entryName}:${state.count}`; }",
      ].join("\n"),
    };
    const fetched: string[] = [];
    const graph = createPluginModuleGraph({
      pluginId: "browser-demo",
      entryPath: "dist/ui.mjs",
      fetchText: async (assetPath) => {
        fetched.push(assetPath);
        const text = files[assetPath];
        if (text === undefined) throw new Error(`missing ${assetPath}`);
        return text;
      },
    });

    const entry = [
      'import { state } from "./ui-store-a1.mjs";',
      'export const entryName = "inbox";',
      'export const loadMainView = () => import("./ui-MainView-b2.mjs");',
      "export const readCount = () => state.count;",
      "export default { activate() {} };",
    ].join("\n");

    try {
      const mod = (await graph.importEntry(entry)) as {
        loadMainView: () => Promise<{ MainView: () => string }>;
        readCount: () => number;
      };
      expect(fetched).toEqual(["dist/ui-store-a1.mjs"]);

      const { MainView } = await mod.loadMainView();
      expect(MainView()).toBe("inbox:1");
      expect(mod.readCount()).toBe(1);
      expect((globalThis as { __ctGraphStoreEvals?: number }).__ctGraphStoreEvals).toBe(1);
      expect(fetched).toEqual(["dist/ui-store-a1.mjs", "dist/ui-MainView-b2.mjs"]);
    } finally {
      graph.dispose();
    }
  });

  it.each(["./dist/ui.mjs", "dist/ui.mjs"])(
    "evaluates the entry once when a lazy chunk imports it back (entry %s)",
    async (entryPath) => {
      const counterKey = `__ctGraphEntryEvals_${entryPath.replace(/\W/g, "_")}`;
      const files: Record<string, string> = {
        "dist/ui-Lazy-c3.mjs": [
          'import { bump } from "./ui.mjs";',
          "export const lazyValue = bump();",
        ].join("\n"),
      };
      const graph = createPluginModuleGraph({
        pluginId: "browser-entry",
        entryPath,
        fetchText: async (assetPath) => {
          const text = files[assetPath];
          if (text === undefined) throw new Error(`missing ${assetPath}`);
          return text;
        },
      });
      const entry = [
        `globalThis.${counterKey} = (globalThis.${counterKey} ?? 0) + 1;`,
        "let count = 0;",
        "export const bump = () => ++count;",
        'export const loadLazy = () => import("./ui-Lazy-c3.mjs");',
        "export default { activate() {} };",
      ].join("\n");

      try {
        const mod = (await graph.importEntry(entry)) as {
          bump: () => number;
          loadLazy: () => Promise<{ lazyValue: number }>;
        };
        const { lazyValue } = await mod.loadLazy();
        expect(lazyValue).toBe(1);
        expect(mod.bump()).toBe(2);
        expect((globalThis as unknown as Record<string, number>)[counterKey]).toBe(1);
      } finally {
        graph.dispose();
      }
    },
  );

  it("loads a single-file entry whose strings and comments mention missing relative imports", async () => {
    const graph = createPluginModuleGraph({
      pluginId: "browser-single",
      entryPath: "dist/ui.mjs",
      fetchText: async (assetPath) => {
        throw new Error(`404 ${assetPath}`);
      },
    });
    const entry = [
      'export const quoted = "import x from \\"./missing.js\\"";',
      "/* import y from './missing.js' */",
      "export const doc = `",
      'import z from "./missing.js";',
      "`;",
      "export const lazyHint = \"call import('./missing.js') later\";",
      "export default { activate() {} };",
    ].join("\n");

    try {
      const mod = (await graph.importEntry(entry)) as { quoted: string; doc: string };
      expect(mod.quoted).toBe('import x from "./missing.js"');
      expect(mod.doc).toContain('import z from "./missing.js";');
    } finally {
      graph.dispose();
    }
  });
});
