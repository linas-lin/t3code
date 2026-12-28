// oxlint-disable effecttsgo/node-builtin-import -- Unit tests create isolated temp directories for Vite plugin verification.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveServerBackedAppDisplayName, resolveWindowTitle } from "../branding.logic";
import {
  applyCtBrandingToIndexHtml,
  applyCtBrandingToWebManifest,
  normalizeWebAppBrand,
  resolveConfiguredWebAppBrand,
  resolveCtWebAppBranding,
} from "../ctBranding";
import { ctWebBrandingPlugin } from "../../vite/ctWebBranding";

describe("ctBranding (CT)", () => {
  it("normalizes web app brand values", () => {
    expect(normalizeWebAppBrand("ct")).toBe("ct");
    expect(normalizeWebAppBrand("  CT  ")).toBe("ct");
    expect(normalizeWebAppBrand("standard")).toBeNull();
    expect(normalizeWebAppBrand("")).toBeNull();
    expect(normalizeWebAppBrand(undefined)).toBeNull();
  });

  it("resolves configured brand from VITE_APP_BRAND with T3CODE_DESKTOP_VARIANT fallback", () => {
    expect(resolveConfiguredWebAppBrand({ VITE_APP_BRAND: "ct" })).toBe("ct");
    expect(
      resolveConfiguredWebAppBrand({ VITE_APP_BRAND: "standard", T3CODE_DESKTOP_VARIANT: "ct" }),
    ).toBeNull();
    expect(resolveConfiguredWebAppBrand({ T3CODE_DESKTOP_VARIANT: "ct" })).toBe("ct");
    expect(resolveConfiguredWebAppBrand({ T3CODE_DESKTOP_VARIANT: "standard" })).toBeNull();
    expect(resolveConfiguredWebAppBrand({})).toBeNull();
  });

  it("resolves CT branding for production and development builds", () => {
    expect(resolveCtWebAppBranding({ appBrand: "ct", development: false })).toEqual({
      baseName: "CT Code",
      stageLabel: "CT",
      displayName: "CT Code",
    });
    expect(resolveCtWebAppBranding({ appBrand: "ct", development: true })).toEqual({
      baseName: "CT Code",
      stageLabel: "Dev",
      displayName: "CT Code (Dev)",
    });
    expect(resolveCtWebAppBranding({ appBrand: "", development: false })).toBeNull();
  });

  it("produces CT Code browser window titles for drafts, threads, and nightly servers", () => {
    const branding = resolveCtWebAppBranding({ appBrand: "ct", development: false });
    expect(branding).not.toBeNull();
    if (!branding) return;

    const stableAppName = resolveServerBackedAppDisplayName({
      baseName: branding.baseName,
      fallbackDisplayName: branding.displayName,
      fallbackStageLabel: branding.stageLabel,
      primaryServerVersion: "0.1.18",
    });
    expect(stableAppName).toBe("CT Code");
    expect(
      resolveWindowTitle({
        appDisplayName: stableAppName,
        projectTitle: null,
        threadTitle: null,
        desktop: false,
      }),
    ).toBe("CT Code");
    expect(
      resolveWindowTitle({
        appDisplayName: stableAppName,
        projectTitle: "Codebase",
        threadTitle: "Investigate bug",
        desktop: false,
      }),
    ).toBe("Codebase / Investigate bug - CT Code");

    const nightlyAppName = resolveServerBackedAppDisplayName({
      baseName: branding.baseName,
      fallbackDisplayName: branding.displayName,
      fallbackStageLabel: branding.stageLabel,
      primaryServerVersion: "0.1.18-nightly.20261228.1",
    });
    expect(nightlyAppName).toBe("CT Code (Nightly)");
  });

  it("rewrites main index.html title and splash copy while handling epub and special characters safely", () => {
    const prodBranding = resolveCtWebAppBranding({ appBrand: "ct", development: false });
    const devBranding = resolveCtWebAppBranding({ appBrand: "ct", development: true });
    expect(prodBranding).not.toBeNull();
    expect(devBranding).not.toBeNull();
    if (!prodBranding || !devBranding) return;

    const mainHtml = [
      "<head><title>T3 Code (Beta)</title></head>",
      '<body><div id="boot-shell-card" aria-label="T3 Code splash screen">',
      '<img id="boot-shell-logo" src="/apple-touch-icon.png" alt="T3 Code" />',
      "<p>This step can take a while with a lot of chat history. T3 Code opens when it's done.</p>",
      "</div></body>",
    ].join("\n");

    const rewritten = applyCtBrandingToIndexHtml(mainHtml, prodBranding);
    expect(rewritten).toContain("<title>CT Code</title>");
    expect(rewritten).toContain('aria-label="CT Code splash screen"');
    expect(rewritten).toContain('alt="CT Code"');
    expect(rewritten).toContain("CT Code opens when it's done.");
    expect(rewritten).not.toContain("T3 Code");

    const devRewritten = applyCtBrandingToIndexHtml(mainHtml, devBranding);
    expect(devRewritten).toContain("<title>CT Code (Dev)</title>");
    expect(devRewritten).toContain('alt="CT Code (Dev)"');

    const specialRewritten = applyCtBrandingToIndexHtml(mainHtml, {
      baseName: "CT $& <Code>",
      stageLabel: "CT",
      displayName: 'CT $& "Code" <1>',
    });
    expect(specialRewritten).toContain("<title>CT $&amp; &quot;Code&quot; &lt;1&gt;</title>");
    expect(specialRewritten).toContain('alt="CT $&amp; &quot;Code&quot; &lt;1&gt;"');

    const epubHtml =
      '<head><title>T3 Code (Beta)</title></head><body><div id="t3-epub-preview"></div></body>';
    expect(applyCtBrandingToIndexHtml(epubHtml, prodBranding)).toBe(
      '<head><title>EPUB preview</title></head><body><div id="t3-epub-preview"></div></body>',
    );

    const otherHtml = "<head><title>Custom</title></head><body><div>other</div></body>";
    expect(applyCtBrandingToIndexHtml(otherHtml, prodBranding)).toBe(otherHtml);
  });

  it("rewrites manifest.webmanifest name and short_name and rejects non-object JSON", () => {
    const branding = resolveCtWebAppBranding({ appBrand: "ct", development: false });
    expect(branding).not.toBeNull();
    if (!branding) return;

    const raw = JSON.stringify({
      id: "/",
      name: "T3 Code",
      short_name: "T3 Code",
      display: "standalone",
    });
    const parsed = JSON.parse(applyCtBrandingToWebManifest(raw, branding)) as Record<
      string,
      unknown
    >;
    expect(parsed).toEqual({
      id: "/",
      name: "CT Code",
      short_name: "CT Code",
      display: "standalone",
    });

    expect(() => applyCtBrandingToWebManifest("null", branding)).toThrow(/plain object/i);
    expect(() => applyCtBrandingToWebManifest("[]", branding)).toThrow(/plain object/i);
    expect(() => applyCtBrandingToWebManifest("{not-json", branding)).toThrow();
  });

  it("wires ctWebBrandingPlugin hooks for build and dev without touching dist outside build", () => {
    expect(ctWebBrandingPlugin(null)).toBeUndefined();

    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ct-web-branding-"));
    try {
      const publicDir = NodePath.join(tempDir, "public");
      const outDir = NodePath.join(tempDir, "dist");
      NodeFS.mkdirSync(publicDir, { recursive: true });
      NodeFS.mkdirSync(outDir, { recursive: true });

      const originalManifest = JSON.stringify({
        id: "/",
        name: "T3 Code",
        short_name: "T3 Code",
      });
      NodeFS.writeFileSync(NodePath.join(publicDir, "manifest.webmanifest"), originalManifest);
      NodeFS.writeFileSync(NodePath.join(outDir, "manifest.webmanifest"), originalManifest);

      const plugin = ctWebBrandingPlugin("ct");
      expect(plugin).toBeDefined();
      if (!plugin) return;

      const configResolved = plugin.configResolved as (config: {
        command: "serve" | "build";
        isProduction: boolean;
        root: string;
        build: { outDir: string };
        publicDir: string;
      }) => void;
      const writeBundle = plugin.writeBundle as (options: { dir?: string }) => void;

      // In serve mode, writeBundle must not mutate pre-existing dist/manifest.webmanifest.
      configResolved({
        command: "serve",
        isProduction: false,
        root: tempDir,
        build: { outDir: "dist" },
        publicDir,
      });
      writeBundle({ dir: outDir });
      expect(
        JSON.parse(NodeFS.readFileSync(NodePath.join(outDir, "manifest.webmanifest"), "utf8")),
      ).toMatchObject({ name: "T3 Code", short_name: "T3 Code" });

      // configureServer handles GET/HEAD for /manifest.webmanifest and passes through POST.
      type Middleware = (
        req: { method?: string; url?: string },
        res: {
          statusCode?: number;
          setHeader: (name: string, value: string) => void;
          end: (body?: string) => void;
        },
        next: (error?: unknown) => void,
      ) => void;
      const middlewares: Middleware[] = [];
      const configureServer = plugin.configureServer as (server: {
        middlewares: { use: (fn: Middleware) => void };
      }) => void;
      configureServer({
        middlewares: {
          use: (fn) => {
            middlewares.push(fn);
          },
        },
      });
      expect(middlewares).toHaveLength(1);
      const middleware = middlewares[0];
      expect(middleware).toBeDefined();
      if (!middleware) return;

      const postNext = vi.fn();
      middleware(
        { method: "POST", url: "/manifest.webmanifest" },
        { setHeader: vi.fn(), end: vi.fn() },
        postNext,
      );
      expect(postNext).toHaveBeenCalledWith();

      const headEnd = vi.fn();
      const headSetHeader = vi.fn();
      const headRes: {
        statusCode?: number;
        setHeader: (name: string, value: string) => void;
        end: (body?: string) => void;
      } = { setHeader: headSetHeader, end: headEnd };
      middleware({ method: "HEAD", url: "/manifest.webmanifest?v=1" }, headRes, vi.fn());
      expect(headRes.statusCode).toBe(200);
      expect(headSetHeader).toHaveBeenCalledWith(
        "Content-Type",
        "application/manifest+json; charset=utf-8",
      );
      expect(headEnd).toHaveBeenCalledWith();

      const getEnd = vi.fn();
      const getRes: {
        statusCode?: number;
        setHeader: (name: string, value: string) => void;
        end: (body?: string) => void;
      } = { setHeader: vi.fn(), end: getEnd };
      middleware({ method: "GET", url: "/manifest.webmanifest" }, getRes, vi.fn());
      expect(getRes.statusCode).toBe(200);
      const servedBody = getEnd.mock.calls[0]?.[0];
      expect(typeof servedBody).toBe("string");
      expect(JSON.parse(servedBody as string)).toMatchObject({
        name: "CT Code",
        short_name: "CT Code",
      });

      // In build mode, writeBundle updates dist/manifest.webmanifest.
      configResolved({
        command: "build",
        isProduction: true,
        root: tempDir,
        build: { outDir: "dist" },
        publicDir,
      });
      writeBundle({ dir: outDir });
      expect(
        JSON.parse(NodeFS.readFileSync(NodePath.join(outDir, "manifest.webmanifest"), "utf8")),
      ).toMatchObject({ name: "CT Code", short_name: "CT Code" });
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
