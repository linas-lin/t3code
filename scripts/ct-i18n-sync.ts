#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone CT i18n sync CLI.
// Keeps upstream `apps/web/src/i18n/translations/*.json` untouched and syncs only CT-added keys
// into `apps/web/src/i18n/ct-translations/{en,zh}.json`.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

type Catalog = Record<string, unknown>;

const checkOnly = process.argv.includes("--check");
const root = NodePath.resolve(import.meta.dirname, "..");
const webDir = NodePath.join(root, "apps/web");
const upstreamEnPath = NodePath.join(webDir, "src/i18n/translations/en.json");
const ctDir = NodePath.join(webDir, "src/i18n/ct-translations");
const ctEnPath = NodePath.join(ctDir, "en.json");
const ctZhPath = NodePath.join(ctDir, "zh.json");
const webGtConfigPath = NodePath.join(webDir, "gt.config.json");

function readJson(filePath: string): Catalog {
  return JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Catalog;
}

function sortCatalog(entries: Iterable<[string, unknown]>): Catalog {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(sorted);
}

function serializeCatalog(catalog: Catalog): string {
  return `${JSON.stringify(catalog, null, 2)}\n`;
}

const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-ct-i18n-"));
try {
  const webGtConfig = readJson(webGtConfigPath) as {
    defaultLocale?: string;
    src?: string[];
  };
  const tmpOutDir = NodePath.join(tmpDir, "translations");
  NodeFS.mkdirSync(tmpOutDir, { recursive: true });
  const tmpConfigPath = NodePath.join(tmpDir, "gt.config.json");
  const relOutPattern = NodePath.relative(webDir, NodePath.join(tmpOutDir, "[locale].json"))
    .split(NodePath.sep)
    .join("/");

  NodeFS.writeFileSync(
    tmpConfigPath,
    JSON.stringify(
      {
        defaultLocale: webGtConfig.defaultLocale ?? "en",
        locales: [],
        src: webGtConfig.src ?? [
          "src/**/*.{ts,tsx}",
          "../../packages/client-runtime/src/**/*.{ts,tsx}",
          "../../packages/shared/src/**/*.{ts,tsx}",
          "!**/*.test.{ts,tsx}",
        ],
        files: {
          gt: {
            output: relOutPattern,
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "-c", tmpConfigPath],
    { cwd: webDir, encoding: "utf8" },
  );
  if (gt.status !== 0) {
    console.error(`gt generate failed:\n${gt.stdout}${gt.stderr}`);
    process.exit(1);
  }

  const fullEn = readJson(NodePath.join(tmpOutDir, "en.json"));
  const upstreamEn = readJson(upstreamEnPath);

  const ctEn = sortCatalog(
    Object.entries(fullEn).filter(
      ([key]) => !Object.prototype.hasOwnProperty.call(upstreamEn, key),
    ),
  );
  const existingZh = NodeFS.existsSync(ctZhPath) ? readJson(ctZhPath) : {};
  const ctZh = sortCatalog(
    Object.entries(ctEn).map(([key, value]) => [
      key,
      Object.prototype.hasOwnProperty.call(existingZh, key) ? existingZh[key] : value,
    ]),
  );

  if (checkOnly) {
    const currentEn = NodeFS.existsSync(ctEnPath) ? readJson(ctEnPath) : {};
    const currentZh = NodeFS.existsSync(ctZhPath) ? readJson(ctZhPath) : {};
    const expectedKeys = Object.keys(ctEn);
    const currentEnKeys = Object.keys(currentEn).sort();
    const currentZhKeys = Object.keys(currentZh).sort();

    const enMismatch =
      currentEnKeys.length !== expectedKeys.length ||
      expectedKeys.some(
        (k) =>
          !Object.prototype.hasOwnProperty.call(currentEn, k) ||
          JSON.stringify(currentEn[k]) !== JSON.stringify(ctEn[k]),
      );
    const missingInZh = expectedKeys.filter(
      (k) => !Object.prototype.hasOwnProperty.call(currentZh, k),
    );
    const extraInZh = currentZhKeys.filter((k) => !Object.prototype.hasOwnProperty.call(ctEn, k));

    if (enMismatch || missingInZh.length > 0 || extraInZh.length > 0) {
      if (enMismatch) {
        console.error("apps/web/src/i18n/ct-translations/en.json is out of date.");
      }
      if (missingInZh.length > 0) {
        console.error(`ct-translations/zh.json is missing ${missingInZh.length} key(s).`);
      }
      if (extraInZh.length > 0) {
        console.error(`ct-translations/zh.json has ${extraInZh.length} extra key(s).`);
      }
      console.error("Run `pnpm i18n:ct:sync` to update CT catalogs.");
      process.exit(1);
    }
    console.log(`CT i18n catalogs are up to date (${expectedKeys.length} keys).`);
  } else {
    NodeFS.mkdirSync(ctDir, { recursive: true });
    NodeFS.writeFileSync(ctEnPath, serializeCatalog(ctEn), "utf8");
    NodeFS.writeFileSync(ctZhPath, serializeCatalog(ctZh), "utf8");
    NodeChildProcess.spawnSync("pnpm", ["exec", "vp", "fmt", "--", ctEnPath, ctZhPath], {
      cwd: root,
      encoding: "utf8",
    });
    const addedCount = Object.keys(ctEn).filter(
      (k) => !Object.prototype.hasOwnProperty.call(existingZh, k),
    ).length;
    console.log(
      `Synced ${Object.keys(ctEn).length} CT i18n keys to apps/web/src/i18n/ct-translations/{en,zh}.json (${addedCount} new in zh.json).`,
    );
  }
} finally {
  NodeFS.rmSync(tmpDir, { recursive: true, force: true });
}
