import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";

import {
  DEFAULT_INBOX_CAPABILITY_BASE_PATH,
  DEFAULT_OPS_CAPABILITY_BASE_PATH,
  DEFAULT_PERSONAL_CAPABILITY_BASE_PATH,
  defaultCapabilityBasePath,
  isPathWithinRoot,
  isValidPluginId,
  matchGitRepoIdentity,
  parseGitRepoIdentifier,
  parsePluginManifest,
  parsePluginManifestJson,
  parsePluginRepoManifest,
  parsePluginRepoManifestJson,
  parseWorkspaceBindingDeclaration,
  PLUGIN_CAPABILITY_NAMES,
  PLUGIN_MCP_MAX_TOOLS,
  resolveSafePluginSubpath,
  validatePluginRelativePath,
} from "./pluginContract.ts";
import { validateAndNormalizeGitUrl, validateGitRef } from "./pluginGitInstaller.ts";

describe("pluginContract", () => {
  it("parses a complete valid ct-plugin.json manifest", () => {
    const result = parsePluginManifest({
      id: "ct-studio",
      name: "CT Studio",
      version: "1.0.0",
      description: "Team workbench plugin",
      apiVersion: 1,
      ui: {
        entry: "app/.build/plugin/ui.mjs",
        css: "app/.build/plugin/ui.css",
      },
      backend: {
        activation: "startup",
        command: ["node", "app/bin/ct-studio.ts", "plugin-server"],
        healthcheck: "/api/health",
        cwd: "app",
      },
      build: {
        command: ["npm", "--prefix", "app", "run", "build:plugin"],
      },
      permissions: ["threads", "workspace", "backend", "threads"],
      contributes: {
        tab: {
          label: "CT Studio",
          icon: "layout-grid",
          shortcut: "Mod+Shift+J",
          defaultOrder: 10,
        },
        slots: ["tab", "mainView", "search", "threadPanel", "settings", "commands", "mainView"],
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).toEqual({
      id: "ct-studio",
      name: "CT Studio",
      version: "1.0.0",
      description: "Team workbench plugin",
      apiVersion: 1,
      ui: {
        entry: "app/.build/plugin/ui.mjs",
        css: "app/.build/plugin/ui.css",
      },
      backend: {
        activation: "startup",
        command: ["node", "app/bin/ct-studio.ts", "plugin-server"],
        healthcheck: "/api/health",
        cwd: "app",
      },
      build: {
        command: ["npm", "--prefix", "app", "run", "build:plugin"],
      },
      permissions: ["threads", "workspace", "backend"],
      contributes: {
        tab: {
          label: "CT Studio",
          icon: "layout-grid",
          shortcut: "Mod+Shift+J",
          defaultOrder: 10,
        },
        slots: ["tab", "mainView", "search", "threadPanel", "settings", "commands"],
      },
    });
  });

  it("applies defaults for backend.activation and backend.healthcheck", () => {
    const result = parsePluginManifest({
      id: "demo-1",
      name: "Demo",
      version: "0.1.0",
      apiVersion: 1,
      backend: {
        command: ["node", "server.mjs"],
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.backend).toEqual({
      activation: "lazy",
      command: ["node", "server.mjs"],
      healthcheck: "/api/health",
    });
  });

  it("rejects unsupported apiVersion, invalid id, and invalid permissions/slots", () => {
    const badVersion = parsePluginManifest({
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      apiVersion: 2,
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error).toContain("apiVersion");
    }

    expect(isValidPluginId("a")).toBe(true);
    expect(isValidPluginId("demo-plugin-1")).toBe(true);
    expect(isValidPluginId("-bad")).toBe(false);
    expect(isValidPluginId("BadUpper")).toBe(false);
    expect(isValidPluginId("a".repeat(41))).toBe(false);

    const badPerm = parsePluginManifest({
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      apiVersion: 1,
      permissions: ["root-shell"],
    });
    expect(badPerm.ok).toBe(false);

    const badSlot = parsePluginManifest({
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      apiVersion: 1,
      contributes: { slots: ["unknownSlot"] },
    });
    expect(badSlot.ok).toBe(false);

    const badJson = parsePluginManifestJson("{not-json");
    expect(badJson.ok).toBe(false);
  });

  it("rejects path traversal in manifest paths and relative path validation", () => {
    expect(validatePluginRelativePath("../secret.js", "ui.entry").ok).toBe(false);
    expect(validatePluginRelativePath("a/../../secret.js", "ui.entry").ok).toBe(false);
    expect(validatePluginRelativePath("/etc/passwd", "ui.entry").ok).toBe(false);
    expect(validatePluginRelativePath("C:/Windows/win.ini", "ui.entry").ok).toBe(false);
    expect(validatePluginRelativePath("dir\\file.js", "ui.entry").ok).toBe(false);
    expect(validatePluginRelativePath("ui.mjs\0.png", "ui.entry").ok).toBe(false);
    expect(validatePluginRelativePath("./dist/ui.mjs", "ui.entry")).toEqual({
      ok: true,
      normalized: "dist/ui.mjs",
    });

    const manifestWithTraversal = parsePluginManifest({
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      apiVersion: 1,
      ui: { entry: "../outside.mjs" },
    });
    expect(manifestWithTraversal.ok).toBe(false);

    expect(isPathWithinRoot("/tmp/plugin", "/tmp/plugin/ui.mjs")).toBe(true);
    expect(isPathWithinRoot("/tmp/plugin", "/tmp/plugin-other/ui.mjs")).toBe(false);
  });

  it.live("blocks symlinks escaping the plugin root directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathApi = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-symlink-test-" });
        const pluginRoot = pathApi.join(base, "plugin");
        const outsideFile = pathApi.join(base, "secret.txt");
        yield* fs.makeDirectory(pluginRoot, { recursive: true });
        yield* fs.writeFileString(outsideFile, "top-secret");
        yield* fs.writeFileString(pathApi.join(pluginRoot, "inside.txt"), "ok");
        yield* fs.symlink(outsideFile, pathApi.join(pluginRoot, "escape.txt"));

        const inside = yield* resolveSafePluginSubpath(
          pluginRoot,
          "inside.txt",
          "asset",
          fs,
          pathApi,
          { requireExisting: true },
        );
        expect(inside.normalized).toBe("inside.txt");

        const escaped = yield* resolveSafePluginSubpath(
          pluginRoot,
          "escape.txt",
          "asset",
          fs,
          pathApi,
          { requireExisting: true },
        ).pipe(Effect.result);
        expect(escaped._tag).toBe("Failure");
        if (escaped._tag === "Failure") {
          expect(escaped.failure.code).toBe("forbidden");
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("validates and normalizes Git URLs and refs safely", () => {
    expect(validateAndNormalizeGitUrl("https://github.com/org/plugin.git").ok).toBe(true);
    expect(validateAndNormalizeGitUrl("ssh://git@github.com/org/plugin.git").ok).toBe(true);
    expect(validateAndNormalizeGitUrl("git@github.com:org/plugin.git")).toEqual({
      ok: true,
      url: "git@github.com:org/plugin.git",
    });
    expect(validateAndNormalizeGitUrl("file:///tmp/repo.git").ok).toBe(true);

    expect(validateAndNormalizeGitUrl("--upload-pack=evil").ok).toBe(false);
    expect(validateAndNormalizeGitUrl("ext::sh -c evil").ok).toBe(false);
    expect(validateAndNormalizeGitUrl("https://github.com/org/repo\nmalicious").ok).toBe(false);
    expect(validateAndNormalizeGitUrl("/local/path").ok).toBe(false);

    expect(validateGitRef("main")).toEqual({ ok: true, ref: "main" });
    expect(validateGitRef("release/v1.0.0").ok).toBe(true);
    expect(validateGitRef("--branch=evil").ok).toBe(false);
    expect(validateGitRef("main..dev").ok).toBe(false);
  });

  it("parses valid optional mcp configuration while keeping apiVersion 1 compatibility", () => {
    const result = parsePluginManifest({
      id: "ct-slack-relay",
      name: "CT Slack Relay",
      version: "1.0.0",
      apiVersion: 1,
      permissions: ["backend", "host-callback", "threads", "mcp"],
      backend: {
        activation: "startup",
        command: ["node", "server.mjs"],
      },
      mcp: {
        callPath: "/api/mcp/call",
        tools: [
          {
            name: "ct_slack_list",
            description: "  List Slack channels  ",
            inputSchema: {
              type: "object",
              properties: {
                query: { type: "string" },
              },
              required: [],
            },
            readOnly: true,
            destructive: false,
          },
        ],
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.apiVersion).toBe(1);
    expect(result.manifest.mcp).toEqual({
      callPath: "/api/mcp/call",
      tools: [
        {
          name: "ct_slack_list",
          description: "List Slack channels",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
            },
            required: [],
          },
          readOnly: true,
          destructive: false,
        },
      ],
    });
  });

  it("rejects invalid mcp callPath, empty/oversized/duplicate/illegal tools, missing backend, and bad schemas", () => {
    const base = {
      id: "demo-mcp",
      name: "Demo MCP",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
    };
    const validTool = {
      name: "demo_tool",
      description: "Valid tool",
      inputSchema: { type: "object", properties: {} },
    };

    const missingBackend = parsePluginManifest({
      id: "demo-mcp",
      name: "Demo MCP",
      version: "1.0.0",
      apiVersion: 1,
      permissions: ["mcp"],
      mcp: { callPath: "/api/mcp/call", tools: [validTool] },
    });
    expect(missingBackend.ok).toBe(false);
    if (!missingBackend.ok) {
      expect(missingBackend.error).toContain("backend");
    }

    // Empty tools list
    expect(
      parsePluginManifest({
        ...base,
        mcp: { callPath: "/api/mcp/call", tools: [] },
      }).ok,
    ).toBe(false);

    // Path traversal / invalid callPath
    for (const badCallPath of [
      "api/mcp/call",
      "//evil.example/call",
      "/api/../secret",
      "/api/%2e%2e/secret",
      "/api/mcp/call?foo=1",
      "/api/mcp/call#frag",
      "/api/mcp\\call",
    ]) {
      expect(
        parsePluginManifest({
          ...base,
          mcp: { callPath: badCallPath, tools: [validTool] },
        }).ok,
        `expected callPath ${badCallPath} to fail`,
      ).toBe(false);
    }

    // Illegal tool names
    for (const badName of ["a", "1tool", "BadName", "has-dash", "a".repeat(65), ""]) {
      expect(
        parsePluginManifest({
          ...base,
          mcp: { callPath: "/api/mcp/call", tools: [{ ...validTool, name: badName }] },
        }).ok,
        `expected tool name ${badName} to fail`,
      ).toBe(false);
    }

    // Duplicate tool names
    expect(
      parsePluginManifest({
        ...base,
        mcp: { callPath: "/api/mcp/call", tools: [validTool, validTool] },
      }).ok,
    ).toBe(false);

    // Max tools cap (32 allowed, 33 rejected)
    const makeTools = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        name: `tool_${idx}`,
        description: `Tool ${idx}`,
        inputSchema: { type: "object" },
      }));
    expect(
      parsePluginManifest({
        ...base,
        mcp: { callPath: "/api/mcp/call", tools: makeTools(PLUGIN_MCP_MAX_TOOLS) },
      }).ok,
    ).toBe(true);
    expect(
      parsePluginManifest({
        ...base,
        mcp: { callPath: "/api/mcp/call", tools: makeTools(PLUGIN_MCP_MAX_TOOLS + 1) },
      }).ok,
    ).toBe(false);

    // Invalid inputSchema / description / flags
    expect(
      parsePluginManifest({
        ...base,
        mcp: {
          callPath: "/api/mcp/call",
          tools: [{ ...validTool, inputSchema: { type: "string" } }],
        },
      }).ok,
    ).toBe(false);
    expect(
      parsePluginManifest({
        ...base,
        mcp: {
          callPath: "/api/mcp/call",
          tools: [{ ...validTool, description: "   " }],
        },
      }).ok,
    ).toBe(false);
    expect(
      parsePluginManifest({
        ...base,
        mcp: {
          callPath: "/api/mcp/call",
          tools: [{ ...validTool, readOnly: "yes" }],
        },
      }).ok,
    ).toBe(false);
  });

  it("parses a valid ct-plugin-repo.json manifest and normalizes subpaths", () => {
    const result = parsePluginRepoManifest({
      apiVersion: 1,
      name: "  CT Code Plugins  ",
      description: "Official plugin collection",
      setup: {
        command: ["pnpm", "install", "--frozen-lockfile"],
      },
      plugins: [
        { id: "ct-slack-relay", path: "./plugins/ct-slack-relay/" },
        { id: "ct-metrics", path: "plugins/ct-metrics" },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).toEqual({
      apiVersion: 1,
      name: "CT Code Plugins",
      description: "Official plugin collection",
      setup: {
        command: ["pnpm", "install", "--frozen-lockfile"],
      },
      plugins: [
        { id: "ct-slack-relay", path: "plugins/ct-slack-relay" },
        { id: "ct-metrics", path: "plugins/ct-metrics" },
      ],
    });

    const jsonResult = parsePluginRepoManifestJson(
      JSON.stringify({
        apiVersion: 1,
        name: "Minimal",
        plugins: [{ id: "alpha", path: "alpha" }],
      }),
    );
    expect(jsonResult.ok).toBe(true);
  });

  it("parses extended lightweight slots and optional contributes.rightDrawer config", () => {
    const result = parsePluginManifest({
      id: "assistant-drawer",
      name: "Assistant Drawer",
      version: "1.0.0",
      apiVersion: 1,
      contributes: {
        rightDrawer: {
          label: "  Assistant  ",
          icon: "panel-right",
          defaultWidth: 420,
          shortcut: "Mod+Shift+A",
        },
        slots: [
          "tab",
          "mainView",
          "search",
          "threadPanel",
          "threadBanner",
          "settings",
          "commands",
          "rightDrawer",
          "headerAction",
          "sidebarFooter",
          "sidebarUtility",
          "composerAction",
          "rightDrawer",
        ],
        sidebarUtility: {
          label: "  Quick Brain  ",
          icon: "brain",
          defaultOrder: 10,
        },
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.apiVersion).toBe(1);
    expect(result.manifest.contributes).toEqual({
      rightDrawer: {
        label: "Assistant",
        icon: "panel-right",
        defaultWidth: 420,
        shortcut: "Mod+Shift+A",
      },
      sidebarUtility: {
        label: "Quick Brain",
        icon: "brain",
        defaultOrder: 10,
      },
      slots: [
        "tab",
        "mainView",
        "search",
        "threadPanel",
        "threadBanner",
        "settings",
        "commands",
        "rightDrawer",
        "headerAction",
        "sidebarFooter",
        "sidebarUtility",
        "composerAction",
      ],
    });

    for (const badUtility of [
      null,
      "brain",
      [],
      { label: "   " },
      { label: 123 },
      { icon: 123 },
      { defaultOrder: "10" },
      { defaultOrder: Number.NaN },
    ]) {
      expect(
        parsePluginManifest({
          id: "bad-utility",
          name: "Bad Utility",
          version: "1.0.0",
          apiVersion: 1,
          contributes: { sidebarUtility: badUtility },
        }).ok,
      ).toBe(false);
    }

    // Boundary widths (280 and 720) and empty rightDrawer object are valid.
    for (const rightDrawer of [{}, { defaultWidth: 280 }, { defaultWidth: 720 }]) {
      const boundaryResult = parsePluginManifest({
        id: "boundary-drawer",
        name: "Boundary Drawer",
        version: "1.0.0",
        apiVersion: 1,
        contributes: { rightDrawer },
      });
      expect(boundaryResult.ok).toBe(true);
    }
  });

  it("validates contributes.tab fields including defaultOrder and rejects invalid values", () => {
    const base = {
      id: "tab-demo",
      name: "Tab Demo",
      version: "1.0.0",
      apiVersion: 1,
    };

    const valid = parsePluginManifest({
      ...base,
      contributes: {
        tab: {
          label: "  Studio  ",
          icon: "layout-grid",
          shortcut: "Mod+Shift+1",
          defaultOrder: -5,
        },
        slots: ["tab", "mainView", "search"],
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.manifest.contributes?.tab).toEqual({
        label: "Studio",
        icon: "layout-grid",
        shortcut: "Mod+Shift+1",
        defaultOrder: -5,
      });
    }

    for (const badTab of [
      null,
      "tab",
      [],
      {},
      { label: "   " },
      { label: 123 },
      { label: "OK", icon: 123 },
      { label: "OK", shortcut: true },
      { label: "OK", defaultOrder: "10" },
      { label: "OK", defaultOrder: Number.NaN },
      { label: "OK", defaultOrder: Number.POSITIVE_INFINITY },
    ]) {
      const bad = parsePluginManifest({
        ...base,
        contributes: { tab: badTab },
      });
      expect(bad.ok, `expected tab=${JSON.stringify(badTab)} to fail`).toBe(false);
    }

    const legacySlot = parsePluginManifest({
      ...base,
      contributes: { slots: ["settingsSection"] },
    });
    expect(legacySlot.ok).toBe(false);
  });

  it("rejects invalid contributes.rightDrawer field types and width bounds", () => {
    const base = {
      id: "bad-drawer",
      name: "Bad Drawer",
      version: "1.0.0",
      apiVersion: 1,
    };

    for (const badRightDrawer of [
      null,
      "drawer",
      [],
      { label: 123 },
      { icon: true },
      { shortcut: ["Mod+K"] },
      { defaultWidth: "400" },
      { defaultWidth: Number.NaN },
      { defaultWidth: Number.POSITIVE_INFINITY },
      { defaultWidth: 279 },
      { defaultWidth: 721 },
    ]) {
      const result = parsePluginManifest({
        ...base,
        contributes: { rightDrawer: badRightDrawer },
      });
      expect(result.ok, `expected rightDrawer=${JSON.stringify(badRightDrawer)} to fail`).toBe(
        false,
      );
    }
  });

  it("parses and deduplicates contributes.supportedContainers and rejects invalid values", () => {
    const base = {
      id: "container-demo",
      name: "Container Demo",
      version: "1.0.0",
      apiVersion: 1,
    };

    const valid = parsePluginManifest({
      ...base,
      contributes: {
        slots: ["mainView"],
        supportedContainers: ["mainView", "modal", "mainView", "rightDrawer"],
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.manifest.apiVersion).toBe(1);
      expect(valid.manifest.contributes?.supportedContainers).toEqual([
        "mainView",
        "modal",
        "rightDrawer",
      ]);
    }

    const emptyValid = parsePluginManifest({
      ...base,
      contributes: {
        supportedContainers: [],
      },
    });
    expect(emptyValid.ok).toBe(true);
    if (emptyValid.ok) {
      expect(emptyValid.manifest.contributes?.supportedContainers).toEqual([]);
    }

    for (const badContainers of [
      null,
      "mainView",
      {},
      [123],
      ["bottomPanel"],
      ["mainView", "unknown"],
    ]) {
      const bad = parsePluginManifest({
        ...base,
        contributes: {
          supportedContainers: badContainers,
        },
      });
      expect(bad.ok, `expected supportedContainers=${JSON.stringify(badContainers)} to fail`).toBe(
        false,
      );
      if (!bad.ok) {
        expect(bad.error).toContain("supportedContainers");
      }
    }
  });

  it("rejects invalid ct-plugin-repo.json manifests (version, duplicates, path traversal, setup.command)", () => {
    // Bad apiVersion
    expect(
      parsePluginRepoManifest({
        apiVersion: 2,
        name: "Repo",
        plugins: [{ id: "alpha", path: "plugins/alpha" }],
      }).ok,
    ).toBe(false);

    // Empty name
    expect(
      parsePluginRepoManifest({
        apiVersion: 1,
        name: "   ",
        plugins: [{ id: "alpha", path: "plugins/alpha" }],
      }).ok,
    ).toBe(false);

    // Empty plugins array
    expect(
      parsePluginRepoManifest({
        apiVersion: 1,
        name: "Repo",
        plugins: [],
      }).ok,
    ).toBe(false);

    // Invalid plugin id
    expect(
      parsePluginRepoManifest({
        apiVersion: 1,
        name: "Repo",
        plugins: [{ id: "Bad_Id", path: "plugins/bad" }],
      }).ok,
    ).toBe(false);

    // Duplicate plugin id
    expect(
      parsePluginRepoManifest({
        apiVersion: 1,
        name: "Repo",
        plugins: [
          { id: "alpha", path: "plugins/alpha-1" },
          { id: "alpha", path: "plugins/alpha-2" },
        ],
      }).ok,
    ).toBe(false);

    // Duplicate normalized path
    expect(
      parsePluginRepoManifest({
        apiVersion: 1,
        name: "Repo",
        plugins: [
          { id: "alpha", path: "plugins/alpha" },
          { id: "beta", path: "./plugins/alpha/" },
        ],
      }).ok,
    ).toBe(false);

    // Path traversal / absolute / backslash / root dot
    for (const badPath of [
      "../escape",
      "plugins/../../escape",
      "/abs/path",
      "plugins\\win",
      ".",
      "",
    ]) {
      expect(
        parsePluginRepoManifest({
          apiVersion: 1,
          name: "Repo",
          plugins: [{ id: "alpha", path: badPath }],
        }).ok,
        `expected subpath "${badPath}" to fail`,
      ).toBe(false);
    }

    // Invalid setup.command
    expect(
      parsePluginRepoManifest({
        apiVersion: 1,
        name: "Repo",
        setup: { command: [] },
        plugins: [{ id: "alpha", path: "plugins/alpha" }],
      }).ok,
    ).toBe(false);
    expect(
      parsePluginRepoManifest({
        apiVersion: 1,
        name: "Repo",
        setup: { command: ["   "] },
        plugins: [{ id: "alpha", path: "plugins/alpha" }],
      }).ok,
    ).toBe(false);
    expect(
      parsePluginRepoManifest({
        apiVersion: 1,
        name: "Repo",
        setup: "pnpm install",
        plugins: [{ id: "alpha", path: "plugins/alpha" }],
      }).ok,
    ).toBe(false);

    // Invalid JSON
    expect(parsePluginRepoManifestJson("{bad-json").ok).toBe(false);
  });
});

describe("workspaceBinding declarations", () => {
  const baseManifest = { id: "ws-plugin", name: "WS", version: "1.0.0", apiVersion: 1 };
  const baseRepo = { apiVersion: 1, name: "Collection", plugins: [{ id: "a", path: "plugins/a" }] };

  it("parses a full declaration at plugin and collection level", () => {
    const declaration = {
      required: false,
      label: "  ct-studio 仓库  ",
      repo: ["github.com/chancetop/ct-studio", "ct-studio"],
      markers: ["./.agents/skills", ".agents/skills", "repos"],
      onboarding: "docs/ct-plugins-onboarding.md",
      cloneDefaultDir: "~/projects",
    };
    const expected = {
      required: false,
      label: "ct-studio 仓库",
      repo: ["github.com/chancetop/ct-studio", "ct-studio"],
      markers: [".agents/skills", "repos"],
      onboarding: "docs/ct-plugins-onboarding.md",
      cloneDefaultDir: "~/projects",
    };

    const plugin = parsePluginManifest({ ...baseManifest, workspaceBinding: declaration });
    expect(plugin.ok && plugin.manifest.workspaceBinding).toEqual(expected);

    const repo = parsePluginRepoManifest({ ...baseRepo, workspaceBinding: declaration });
    expect(repo.ok && repo.manifest.workspaceBinding).toEqual(expected);
  });

  it("keeps omitted fields absent so plugin-level overrides can merge", () => {
    const parsed = parseWorkspaceBindingDeclaration({ repo: "owner/name" });
    expect(parsed).toEqual({ ok: true, workspaceBinding: { repo: ["owner/name"] } });
    expect(parseWorkspaceBindingDeclaration({})).toEqual({ ok: true, workspaceBinding: {} });
    const withoutBinding = parsePluginManifest(baseManifest);
    expect(withoutBinding.ok && "workspaceBinding" in withoutBinding.manifest).toBe(false);
  });

  it.each([
    [[], "must be an object"],
    [{ required: "yes" }, "required' must be a boolean"],
    [{ label: "  " }, "label' must be a non-empty string"],
    [{ repo: [] }, "repo' must be a string or a non-empty array"],
    [{ repo: ["has space/x"] }, "repo[0]' must be a repository identifier"],
    [{ repo: [42] }, "repo[0]' must be a repository identifier"],
    [{ markers: ".agents" }, "markers' must be an array"],
    [{ markers: ["../outside"] }, "must not traverse outside"],
    [{ markers: ["/abs"] }, "must be a relative path"],
    [{ onboarding: "../x.md" }, "must not traverse outside"],
    [{ cloneDefaultDir: "relative/dir" }, "cloneDefaultDir' must be an absolute path"],
  ])("rejects invalid declaration %j", (declaration, message) => {
    const plugin = parsePluginManifest({ ...baseManifest, workspaceBinding: declaration });
    expect(plugin.ok).toBe(false);
    if (!plugin.ok) expect(plugin.error).toContain(message);

    const repo = parsePluginRepoManifest({ ...baseRepo, workspaceBinding: declaration });
    expect(repo.ok).toBe(false);
    if (!repo.ok) {
      expect(repo.error).toContain(message);
    }
  });

  it("allows workspaceBinding: false only in plugin manifests and rejects it in repo manifests", () => {
    const pluginOptOut = parsePluginManifest({ ...baseManifest, workspaceBinding: false });
    expect(pluginOptOut.ok).toBe(true);
    if (pluginOptOut.ok) {
      expect(pluginOptOut.manifest.workspaceBinding).toBe(false);
    }

    const pluginTrue = parsePluginManifest({ ...baseManifest, workspaceBinding: true });
    expect(pluginTrue.ok).toBe(false);
    if (!pluginTrue.ok) expect(pluginTrue.error).toContain("must be an object");

    const repoOptOut = parsePluginRepoManifest({ ...baseRepo, workspaceBinding: false });
    expect(repoOptOut.ok).toBe(false);
    if (!repoOptOut.ok) {
      expect(repoOptOut.error).toMatch(/^Repository manifest field 'workspaceBinding/);
      expect(repoOptOut.error).toContain("must be an object");
    }
  });

  it("names repository-manifest errors after the repository manifest", () => {
    const repo = parsePluginRepoManifest({ ...baseRepo, workspaceBinding: { required: 1 } });
    expect(repo.ok).toBe(false);
    if (!repo.ok) expect(repo.error).toMatch(/^Repository manifest field 'workspaceBinding/);
  });
});

describe("git repo identifiers", () => {
  it.each([
    ["git@github.com:chancetop/ct-studio.git", "github.com", "chancetop", "ct-studio"],
    ["git@github-linas:Linas-Lin/CT-Studio.git", "github-linas", "linas-lin", "ct-studio"],
    ["ssh://git@github.com:22/chancetop/ct-studio.git", "github.com", "chancetop", "ct-studio"],
    ["https://github.com/chancetop/ct-studio", "github.com", "chancetop", "ct-studio"],
    ["https://gitlab.com/group/sub/ct-studio.git/", "gitlab.com", "group/sub", "ct-studio"],
    ["github.com/chancetop/ct-studio", "github.com", "chancetop", "ct-studio"],
    ["chancetop/ct-studio", null, "chancetop", "ct-studio"],
    ["ct-studio", null, null, "ct-studio"],
    ["file:///Users/me/repos/ct-studio.git", null, "users/me/repos", "ct-studio"],
  ])("normalizes %s", (raw, host, owner, name) => {
    expect(parseGitRepoIdentifier(raw)).toEqual({ host, owner, name });
  });

  it.each(["", "  ", "has space", "../escape/x", "https://"])("rejects %j", (raw) => {
    expect(parseGitRepoIdentifier(raw)).toBeNull();
  });

  it("matches forks by repo name and ranks exact owner/name higher", () => {
    const declared = [parseGitRepoIdentifier("chancetop/ct-studio")!];
    const upstream = parseGitRepoIdentifier("git@github.com:chancetop/ct-studio.git")!;
    const fork = parseGitRepoIdentifier("git@github-linas:linas-lin/ct-studio.git")!;
    const other = parseGitRepoIdentifier("git@github.com:chancetop/t3code.git")!;
    expect(matchGitRepoIdentity(declared, upstream)).toBe("exact");
    expect(matchGitRepoIdentity(declared, fork)).toBe("name");
    expect(matchGitRepoIdentity(declared, other)).toBeNull();
    expect(matchGitRepoIdentity([parseGitRepoIdentifier("ct-studio")!], upstream)).toBe("name");
  });
});

describe("readOnlyPolicy, codeExplorer, capabilities.inbox, and declarative plugins", () => {
  it("parses pure declarative plugins with no ui and no backend", () => {
    const result = parsePluginManifest({
      id: "workspace-policy",
      name: "Workspace Policy",
      version: "1.0.0",
      apiVersion: 1,
      permissions: ["read-only-policy"],
      contributes: {
        readOnlyPolicy: {
          workspace: {
            matchBoundWorkspace: true,
            markers: ["./.agents/skills/query-data/scripts/cli.mjs"],
          },
          allowBuiltInReadOnlyCommands: true,
          scripts: [
            {
              runtime: "node",
              path: ".agents/skills/query-data/scripts/cli.mjs",
              subcommands: ["profiles", "check", "profiles"],
              disallowedFlags: ["--no-limit", "-x", "--no-limit"],
            },
            {
              runtime: "python",
              path: ".agents/skills/link-repo/scripts/repo.py",
              subcommands: ["status"],
              leadingValueFlags: ["--target"],
            },
            {
              runtime: "python",
              path: ".agents/skills/setup/scripts/steps.py",
              exactArgSequences: [["update", "--hook"]],
            },
            {
              runtime: "shell",
              path: ".agents/skills/ct-vpn/scripts/check-vpn-status.sh",
            },
          ],
          mcpTools: [
            {
              servers: ["ct-mcp_datadog", "datadog"],
              tools: ["search_datadog_logs"],
            },
            {
              servers: ["atlassian"],
              toolPrefixes: ["get", "read"],
            },
          ],
          sensitivePathNames: ["slack-relay.json"],
        },
        codeExplorer: {
          repoCollections: [
            {
              matchBoundWorkspace: true,
              markers: ["repos"],
              subdir: "./repos/",
              originLabel: "repos/",
              rootWarning: "Contains worktrees/ which may return duplicate search matches.",
              deprioritizeRoot: true,
            },
          ],
        },
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.ui).toBeUndefined();
    expect(result.manifest.backend).toBeUndefined();
    expect(result.manifest.permissions).toEqual(["read-only-policy"]);
    expect(result.manifest.contributes?.readOnlyPolicy).toEqual({
      workspace: {
        matchBoundWorkspace: true,
        markers: [".agents/skills/query-data/scripts/cli.mjs"],
      },
      allowBuiltInReadOnlyCommands: true,
      scripts: [
        {
          runtime: "node",
          path: ".agents/skills/query-data/scripts/cli.mjs",
          subcommands: ["profiles", "check"],
          disallowedFlags: ["--no-limit", "-x"],
        },
        {
          runtime: "python",
          path: ".agents/skills/link-repo/scripts/repo.py",
          subcommands: ["status"],
          leadingValueFlags: ["--target"],
        },
        {
          runtime: "python",
          path: ".agents/skills/setup/scripts/steps.py",
          exactArgSequences: [["update", "--hook"]],
        },
        {
          runtime: "shell",
          path: ".agents/skills/ct-vpn/scripts/check-vpn-status.sh",
        },
      ],
      mcpTools: [
        {
          servers: ["ct-mcp_datadog", "datadog"],
          tools: ["search_datadog_logs"],
        },
        {
          servers: ["atlassian"],
          toolPrefixes: ["get", "read"],
        },
      ],
      sensitivePathNames: ["slack-relay.json"],
    });
    expect(result.manifest.contributes?.codeExplorer?.repoCollections).toEqual([
      {
        matchBoundWorkspace: true,
        markers: ["repos"],
        subdir: "repos",
        originLabel: "repos/",
        rootWarning: "Contains worktrees/ which may return duplicate search matches.",
        deprioritizeRoot: true,
      },
    ]);
  });

  it("rejects invalid readOnlyPolicy declarations (missing permission, traversal, regex prefixes)", () => {
    const missingPerm = parsePluginManifest({
      id: "policy-no-perm",
      name: "Policy",
      version: "1.0.0",
      apiVersion: 1,
      contributes: {
        readOnlyPolicy: {
          workspace: { matchBoundWorkspace: true },
        },
      },
    });
    expect(missingPerm.ok).toBe(false);
    if (!missingPerm.ok) expect(missingPerm.error).toContain("read-only-policy");

    const invalidCases: Array<[Record<string, unknown>, string]> = [
      [
        {
          workspace: { markers: ["../secret"] },
        },
        "traverse outside",
      ],
      [
        {
          workspace: { markers: ["/etc/passwd"] },
        },
        "relative path",
      ],
      [
        {
          workspace: { matchBoundWorkspace: true },
          scripts: [{ runtime: "node", path: "../evil.js", subcommands: ["check"] }],
        },
        "traverse outside",
      ],
      [
        {
          workspace: { matchBoundWorkspace: true },
          mcpTools: [{ servers: ["atlassian"], toolPrefixes: ["^(get|set).*"] }],
        },
        "literal prefix",
      ],
      [
        {
          workspace: { matchBoundWorkspace: true },
          mcpTools: [{ servers: ["atlassian"] }],
        },
        "tools",
      ],
      [
        {
          workspace: { matchBoundWorkspace: true },
          scripts: [
            {
              runtime: "node",
              path: "scripts/cli.mjs",
              disallowedFlags: ["not-a-flag"],
            },
          ],
        },
        "disallowedFlags[0]",
      ],
      [
        {
          workspace: { matchBoundWorkspace: true },
          scripts: [
            {
              runtime: "node",
              path: "scripts/cli.mjs",
              disallowedFlags: Array.from({ length: 33 }, (_, idx) => `--flag-${idx}`),
            },
          ],
        },
        "disallowedFlags",
      ],
      [
        {
          workspace: { matchBoundWorkspace: true },
          mcpTools: [{ servers: ["t3-code"], tools: ["read_something"] }],
        },
        "reserved host server",
      ],
      [
        {
          workspace: { matchBoundWorkspace: true },
          mcpTools: [{ servers: ["T3-Code_extra"], tools: ["read_something"] }],
        },
        "reserved host server",
      ],
      [
        {
          workspace: { matchBoundWorkspace: true },
          sensitivePathNames: ["../.env"],
        },
        "safe filename",
      ],
    ];

    for (const [readOnlyPolicy, expectedError] of invalidCases) {
      const res = parsePluginManifest({
        id: "policy-bad",
        name: "Policy",
        version: "1.0.0",
        apiVersion: 1,
        permissions: ["read-only-policy"],
        contributes: { readOnlyPolicy },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain(expectedError);
    }
  });

  it("rejects invalid codeExplorer.repoCollections declarations", () => {
    for (const badCollection of [
      { subdir: "../repos" },
      { subdir: "repos", markers: ["nested/marker"] },
      { subdir: "repos", originLabel: "x".repeat(41) },
      { subdir: "repos", rootWarning: "w".repeat(201) },
    ]) {
      const res = parsePluginManifest({
        id: "explorer-bad",
        name: "Explorer",
        version: "1.0.0",
        apiVersion: 1,
        contributes: {
          codeExplorer: {
            repoCollections: [badCollection],
          },
        },
      });
      expect(res.ok).toBe(false);
    }
  });

  it("parses capabilities.inbox with default and custom basePath and requires backend", () => {
    const withDefault = parsePluginManifest({
      id: "team-inbox",
      name: "Team Inbox",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        inbox: { apiVersion: 1 },
      },
    });
    expect(withDefault.ok).toBe(true);
    if (withDefault.ok) {
      expect(withDefault.manifest.capabilities?.inbox).toEqual({
        apiVersion: 1,
        basePath: "/api/items",
      });
    }

    const withCustom = parsePluginManifest({
      id: "team-inbox",
      name: "Team Inbox",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        inbox: { apiVersion: 1, basePath: "/v2/inbox/" },
      },
    });
    expect(withCustom.ok).toBe(true);
    if (withCustom.ok) {
      expect(withCustom.manifest.capabilities?.inbox).toEqual({
        apiVersion: 1,
        basePath: "/v2/inbox",
      });
    }

    const noBackend = parsePluginManifest({
      id: "team-inbox",
      name: "Team Inbox",
      version: "1.0.0",
      apiVersion: 1,
      capabilities: {
        inbox: { apiVersion: 1 },
      },
    });
    expect(noBackend.ok).toBe(false);
    if (!noBackend.ok) expect(noBackend.error).toContain("backend");

    const badVersion = parsePluginManifest({
      id: "team-inbox",
      name: "Team Inbox",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        inbox: { apiVersion: 2 },
      },
    });
    expect(badVersion.ok).toBe(false);

    const badBasePath = parsePluginManifest({
      id: "team-inbox",
      name: "Team Inbox",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        inbox: { apiVersion: 1, basePath: "/api/../secret" },
      },
    });
    expect(badBasePath.ok).toBe(false);
  });

  it("parses capabilities.ops alongside inbox with default and custom basePath and requires backend", () => {
    expect(PLUGIN_CAPABILITY_NAMES).toEqual(["inbox", "ops", "personal"]);
    expect(DEFAULT_INBOX_CAPABILITY_BASE_PATH).toBe("/api/items");
    expect(DEFAULT_OPS_CAPABILITY_BASE_PATH).toBe("/api/capabilities/ops");
    expect(DEFAULT_PERSONAL_CAPABILITY_BASE_PATH).toBe("/api/capabilities/personal");
    expect(defaultCapabilityBasePath("personal")).toBe("/api/capabilities/personal");

    const withDefault = parsePluginManifest({
      id: "ct-ops",
      name: "CT Ops",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        ops: { apiVersion: 1 },
      },
    });
    expect(withDefault.ok).toBe(true);
    if (withDefault.ok) {
      expect(withDefault.manifest.capabilities).toEqual({
        ops: {
          apiVersion: 1,
          basePath: "/api/capabilities/ops",
        },
      });
    }

    const withCustomAndInbox = parsePluginManifest({
      id: "ct-ops",
      name: "CT Ops",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        inbox: { apiVersion: 1 },
        ops: { apiVersion: 1, basePath: "/v2/ops/" },
      },
    });
    expect(withCustomAndInbox.ok).toBe(true);
    if (withCustomAndInbox.ok) {
      expect(withCustomAndInbox.manifest.capabilities).toEqual({
        inbox: { apiVersion: 1, basePath: "/api/items" },
        ops: { apiVersion: 1, basePath: "/v2/ops" },
      });
    }

    const noBackend = parsePluginManifest({
      id: "ct-ops",
      name: "CT Ops",
      version: "1.0.0",
      apiVersion: 1,
      capabilities: {
        ops: { apiVersion: 1 },
      },
    });
    expect(noBackend.ok).toBe(false);
    if (!noBackend.ok) expect(noBackend.error).toContain("capabilities.ops");

    const badVersion = parsePluginManifest({
      id: "ct-ops",
      name: "CT Ops",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        ops: { apiVersion: 2 },
      },
    });
    expect(badVersion.ok).toBe(false);

    const badBasePath = parsePluginManifest({
      id: "ct-ops",
      name: "CT Ops",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        ops: { apiVersion: 1, basePath: "/ops/../secret" },
      },
    });
    expect(badBasePath.ok).toBe(false);
  });

  it("validates optional mcp.hint", () => {
    const baseMcpManifest = {
      id: "ops-plugin",
      name: "Ops Plugin",
      version: "1.0.0",
      apiVersion: 1,
      permissions: ["backend", "mcp"],
      backend: { command: ["node", "server.mjs"] },
      mcp: {
        callPath: "/api/mcp/call",
        tools: [
          {
            name: "ops_ping",
            description: "Ping",
            inputSchema: { type: "object" },
          },
        ],
      },
    };

    const valid = parsePluginManifest({
      ...baseMcpManifest,
      mcp: { ...baseMcpManifest.mcp, hint: "  VPN (ops_vpn_*), logs (ops_logs_*)  " },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.manifest.mcp?.hint).toBe("VPN (ops_vpn_*), logs (ops_logs_*)");
    }

    for (const badHint of ["", "   ", "line1\nline2", "a".repeat(161), 42]) {
      const invalid = parsePluginManifest({
        ...baseMcpManifest,
        mcp: { ...baseMcpManifest.mcp, hint: badHint },
      });
      expect(invalid.ok).toBe(false);
    }
  });

  it("parses capabilities.personal with default and custom basePath and validates constraints", () => {
    const withDefault = parsePluginManifest({
      id: "personal-plugin",
      name: "Personal Plugin",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        personal: { apiVersion: 1 },
      },
    });
    expect(withDefault.ok).toBe(true);
    if (withDefault.ok) {
      expect(withDefault.manifest.capabilities).toEqual({
        personal: {
          apiVersion: 1,
          basePath: "/api/capabilities/personal",
        },
      });
    }

    const withCustom = parsePluginManifest({
      id: "personal-plugin",
      name: "Personal Plugin",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        personal: { apiVersion: 1, basePath: "/v2/personal/" },
      },
    });
    expect(withCustom.ok).toBe(true);
    if (withCustom.ok) {
      expect(withCustom.manifest.capabilities).toEqual({
        personal: {
          apiVersion: 1,
          basePath: "/v2/personal",
        },
      });
    }

    const noBackend = parsePluginManifest({
      id: "personal-plugin",
      name: "Personal Plugin",
      version: "1.0.0",
      apiVersion: 1,
      capabilities: {
        personal: { apiVersion: 1 },
      },
    });
    expect(noBackend.ok).toBe(false);
    if (!noBackend.ok) expect(noBackend.error).toContain("capabilities.personal");

    const badVersion = parsePluginManifest({
      id: "personal-plugin",
      name: "Personal Plugin",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        personal: { apiVersion: 2 },
      },
    });
    expect(badVersion.ok).toBe(false);

    const badBasePath = parsePluginManifest({
      id: "personal-plugin",
      name: "Personal Plugin",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      capabilities: {
        personal: { apiVersion: 1, basePath: "/personal/../secret" },
      },
    });
    expect(badBasePath.ok).toBe(false);
  });

  it("parses and validates contributes.turnContext permissions, backend, path, and timeoutMs", () => {
    const baseManifest = {
      id: "ctx-plugin",
      name: "Context Plugin",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      permissions: ["backend", "threads"],
    };

    const validDefault = parsePluginManifest({
      ...baseManifest,
      contributes: {
        turnContext: {
          path: "/api/capabilities/personal/turn-context",
        },
      },
    });
    expect(validDefault.ok).toBe(true);
    if (validDefault.ok) {
      expect(validDefault.manifest.contributes?.turnContext).toEqual({
        path: "/api/capabilities/personal/turn-context",
      });
    }

    const validWithTimeout = parsePluginManifest({
      ...baseManifest,
      contributes: {
        turnContext: {
          path: "/api/turn-context",
          timeoutMs: 1200,
          includeFollowUpTurns: true,
        },
      },
    });
    expect(validWithTimeout.ok).toBe(true);
    if (validWithTimeout.ok) {
      expect(validWithTimeout.manifest.contributes?.turnContext).toEqual({
        path: "/api/turn-context",
        timeoutMs: 1200,
        includeFollowUpTurns: true,
      });
    }

    const badFollowUp = parsePluginManifest({
      ...baseManifest,
      contributes: {
        turnContext: {
          path: "/api/turn-context",
          includeFollowUpTurns: "yes",
        },
      },
    });
    expect(badFollowUp.ok).toBe(false);

    const missingBackend = parsePluginManifest({
      id: "ctx-plugin",
      name: "Context Plugin",
      version: "1.0.0",
      apiVersion: 1,
      permissions: ["backend", "threads"],
      contributes: {
        turnContext: { path: "/api/turn-context" },
      },
    });
    expect(missingBackend.ok).toBe(false);

    const missingBackendPerm = parsePluginManifest({
      ...baseManifest,
      permissions: ["threads"],
      contributes: {
        turnContext: { path: "/api/turn-context" },
      },
    });
    expect(missingBackendPerm.ok).toBe(false);

    const missingThreadsPerm = parsePluginManifest({
      ...baseManifest,
      permissions: ["backend"],
      contributes: {
        turnContext: { path: "/api/turn-context" },
      },
    });
    expect(missingThreadsPerm.ok).toBe(false);

    for (const badPath of [
      "api/turn-context",
      "//evil.example/ctx",
      "/api/../turn-context",
      "/api/turn-context?x=1",
      "/api/turn-context#frag",
      "",
    ]) {
      const bad = parsePluginManifest({
        ...baseManifest,
        contributes: {
          turnContext: { path: badPath },
        },
      });
      expect(bad.ok, `expected path ${badPath} to fail`).toBe(false);
    }

    for (const badTimeout of [99, 3001, 0, -10, Number.NaN, Number.POSITIVE_INFINITY, "500"]) {
      const bad = parsePluginManifest({
        ...baseManifest,
        contributes: {
          turnContext: { path: "/api/turn-context", timeoutMs: badTimeout },
        },
      });
      expect(bad.ok, `expected timeoutMs ${String(badTimeout)} to fail`).toBe(false);
    }
  });

  it("parses optional top-level manifest icon and rejects empty or non-string values", () => {
    const ok = parsePluginManifest({
      id: "ba-lab",
      name: "BA Lab",
      version: "0.1.0",
      icon: "  flask-conical  ",
      apiVersion: 1,
      contributes: { slots: ["settings"] },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.manifest.icon).toBe("flask-conical");
    }

    for (const badIcon of ["", "   ", 123, null, {}]) {
      const bad = parsePluginManifest({
        id: "ba-lab",
        name: "BA Lab",
        version: "0.1.0",
        icon: badIcon,
        apiVersion: 1,
      });
      expect(bad.ok).toBe(false);
    }
  });
});
