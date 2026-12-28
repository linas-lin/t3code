// oxlint-disable effecttsgo/node-builtin-import -- Vite plugin hooks run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";

import {
  applyCtBrandingToIndexHtml,
  applyCtBrandingToWebManifest,
  resolveCtWebAppBranding,
  type WebAppBrand,
} from "../src/ctBranding";

const WEB_MANIFEST_FILENAME = "manifest.webmanifest";

export function ctWebBrandingPlugin(appBrand: WebAppBrand | null): Plugin | undefined {
  if (appBrand !== "ct") {
    return undefined;
  }

  let isBuild = false;
  let development = false;
  let rootDir = "";
  let outDir = "dist";
  let publicDir = "";

  const currentBranding = () => resolveCtWebAppBranding({ appBrand, development });

  return {
    name: "t3code:ct-web-branding",
    configResolved(config) {
      isBuild = config.command === "build";
      development = !config.isProduction;
      rootDir = config.root;
      outDir = config.build.outDir;
      publicDir = config.publicDir;
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const branding = currentBranding();
        if (!branding) return html;
        return applyCtBrandingToIndexHtml(html, branding);
      },
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const method = req.method?.toUpperCase() ?? "GET";
        if (method !== "GET" && method !== "HEAD") {
          return next();
        }

        const urlPath = req.url?.split("?", 1)[0];
        if (urlPath !== `/${WEB_MANIFEST_FILENAME}`) {
          return next();
        }

        const branding = currentBranding();
        if (!branding || !publicDir) {
          return next();
        }

        const manifestPath = NodePath.join(publicDir, WEB_MANIFEST_FILENAME);
        if (!NodeFS.existsSync(manifestPath)) {
          return next();
        }

        try {
          const rawManifest = NodeFS.readFileSync(manifestPath, "utf8");
          const updatedManifest = applyCtBrandingToWebManifest(rawManifest, branding);
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
          if (method === "HEAD") {
            res.end();
            return;
          }
          res.end(updatedManifest);
        } catch (error) {
          next(error);
        }
      });
    },
    writeBundle(options) {
      if (!isBuild) return;

      const branding = currentBranding();
      if (!branding) return;

      const targetDir = options.dir ?? (rootDir ? NodePath.resolve(rootDir, outDir) : "");
      if (!targetDir) return;

      const manifestPath = NodePath.resolve(targetDir, WEB_MANIFEST_FILENAME);
      if (!NodeFS.existsSync(manifestPath)) return;

      const rawManifest = NodeFS.readFileSync(manifestPath, "utf8");
      const updatedManifest = applyCtBrandingToWebManifest(rawManifest, branding);
      NodeFS.writeFileSync(manifestPath, updatedManifest, "utf8");
    },
  };
}
