import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ancestorDirectoryPaths,
  buildAvailableRepoScopes,
  buildFilteredTreeRows,
  buildRepoScopeId,
  filterAndSortRepoScopes,
  findFileNameMatchRanges,
  flattenVisibleTreeRows,
  formatCompactParentPath,
  isTestFilePath,
  matchesPathFilter,
  partitionSelectedScopeChips,
  pickInitialSelectedScopeIds,
  rankFileSearchHits,
  scoreFileSearchHit,
} from "./repoScope.logic";

const ENV = "env-1" as EnvironmentId;

describe("repoScope.logic", () => {
  it("deduplicates registered projects and plugin-discovered repos while putting deprioritized roots last", () => {
    const rootAnnotations = new Map([
      [
        buildRepoScopeId(ENV, "/work/monorepo-root"),
        {
          warning: "Contains worktrees/ which may return duplicate search matches.",
          deprioritized: true,
        },
      ],
    ]);

    const scopes = buildAvailableRepoScopes({
      projects: [
        { environmentId: ENV, title: "monorepo-root", workspaceRoot: "/work/monorepo-root" },
        {
          environmentId: ENV,
          title: "blueapron-project",
          workspaceRoot: "/work/blueapron-project",
        },
      ],
      pluginRepos: [
        {
          environmentId: ENV,
          name: "blueapron-project",
          cwd: "/work/monorepo-root/repos/blueapron-project",
          originLabel: "repos/",
        },
        {
          environmentId: ENV,
          name: "protos",
          cwd: "/work/monorepo-root/repos/protos",
          originLabel: "repos/",
        },
      ],
      customRepos: [{ environmentId: ENV, name: "extra", cwd: "/work/extra/" }],
      rootAnnotations,
    });

    expect(
      scopes.map((s) => ({
        name: s.name,
        origin: s.origin,
        originLabel: s.originLabel,
        deprioritized: Boolean(s.deprioritized),
        warning: s.warning,
      })),
    ).toEqual([
      {
        name: "blueapron-project",
        origin: "project",
        originLabel: undefined,
        deprioritized: false,
        warning: undefined,
      },
      {
        name: "extra",
        origin: "custom",
        originLabel: undefined,
        deprioritized: false,
        warning: undefined,
      },
      {
        name: "protos",
        origin: "plugin",
        originLabel: "repos/",
        deprioritized: false,
        warning: undefined,
      },
      {
        name: "monorepo-root",
        origin: "project",
        originLabel: undefined,
        deprioritized: true,
        warning: "Contains worktrees/ which may return duplicate search matches.",
      },
    ]);
  });

  it("matches comma/space separated include and exclude path filters", () => {
    expect(matchesPathFilter("src/order/CartService.java", "*.java, !*Test.java")).toBe(true);
    expect(matchesPathFilter("src/order/CartServiceTest.java", "*.java, !*Test.java")).toBe(false);
    expect(matchesPathFilter("src/order/CartService.ts", "*.java")).toBe(false);
    expect(matchesPathFilter("src/order/CartService.java", "order/")).toBe(true);
    expect(matchesPathFilter("src/billing/Invoice.java", "order/")).toBe(false);
  });

  it("selects active primary project initially and avoids auto-selecting deprioritized root", () => {
    const rootAnnotations = new Map([
      [buildRepoScopeId(ENV, "/work/monorepo-root"), { deprioritized: true }],
    ]);
    const scopes = buildAvailableRepoScopes({
      projects: [
        { environmentId: ENV, title: "monorepo-root", workspaceRoot: "/work/monorepo-root" },
        {
          environmentId: ENV,
          title: "blueapron-project",
          workspaceRoot: "/work/blueapron-project",
        },
      ],
      pluginRepos: [
        { environmentId: ENV, name: "protos", cwd: "/work/monorepo-root/repos/protos" },
      ],
      customRepos: [],
      rootAnnotations,
    });

    expect(
      pickInitialSelectedScopeIds({
        available: scopes,
        activeCwd: "/work/blueapron-project",
        activeEnvironmentId: ENV,
      }),
    ).toEqual([`${ENV}::/work/blueapron-project`]);

    expect(
      pickInitialSelectedScopeIds({
        available: scopes,
        activeCwd: "/work/monorepo-root",
        activeEnvironmentId: ENV,
      }),
    ).toEqual([]);
  });

  it("compacts deep Java/monorepo parent paths while keeping module and trailing packages", () => {
    expect(
      formatCompactParentPath(
        "backend/ba-auto-ship-service/src/main/java/com/blueapron/autoship/order/service/AutoShipGenerateOrderService.java",
      ),
    ).toBe("ba-auto-ship-service / … / order/service");
    expect(formatCompactParentPath("apps/web/src/App.tsx")).toBe("apps/web/src");
    expect(formatCompactParentPath("README.md")).toBe("");
  });

  it("detects test files and highlights direct or fuzzy filename matches", () => {
    expect(isTestFilePath("backend/ba-auto-ship-service/src/test/java/OrderServiceTest.java")).toBe(
      true,
    );
    expect(isTestFilePath("backend/ba-auto-ship-service/src/main/java/OrderService.java")).toBe(
      false,
    );
    expect(findFileNameMatchRanges("AutoShipGenerateOrderService.java", "GenerateOrder")).toEqual([
      { start: 8, end: 21 },
    ]);
    expect(findFileNameMatchRanges("GenerateOrderService.java", "gos")).toEqual([
      { start: 0, end: 1 },
      { start: 8, end: 9 },
      { start: 13, end: 14 },
    ]);
  });

  it("ranks package-qualified filename queries by directory segments plus filename", () => {
    const fileHit = (relativePath: string) => ({
      relativePath,
      fileName: relativePath.split("/").at(-1)!,
    });
    const autoShip = [
      fileHit(
        "backend/ba-auto-ship-service/src/main/java/app/ba/autoship/job/AutoShipRefreshDeliveryOptionTask.java",
      ),
    ];
    const inventory = [
      fileHit(
        "backend/ba-inventory-service/src/main/java/app/ba/inventory/cache/RecipeIngredientUsageCache.java",
      ),
    ];
    const product = [
      fileHit(
        "backend/blueapron-product-service/src/main/java/app/ba/product/web/RecipeController.java",
      ),
      fileHit(
        "backend/blueapron-product-service/src/main/java/app/ba/product/domain/BlueChefRecipe.java",
      ),
    ];

    for (const query of ["domain.BlueChefRecipe", "domain/BlueChefRecipe"]) {
      const ranked = rankFileSearchHits([autoShip, inventory, product], query);
      expect(ranked[0]!.fileName).toBe("BlueChefRecipe.java");
      expect(findFileNameMatchRanges("BlueChefRecipe.java", query)).toEqual([
        { start: 0, end: 14 },
      ]);
    }
    expect(
      scoreFileSearchHit(
        fileHit("src/main/java/app/ba/product/web/BlueChefRecipe.java"),
        "domain.BlueChefRecipe",
      ),
    ).toBeLessThan(
      scoreFileSearchHit(
        fileHit("src/main/java/app/ba/product/domain/BlueChefRecipe.java"),
        "domain.BlueChefRecipe",
      ),
    );
  });

  it("keeps filename queries with extensions and plain names ranked by filename", () => {
    const batch = [
      { relativePath: "src/BlueChefRecipeService.java", fileName: "BlueChefRecipeService.java" },
      { relativePath: "src/BlueChefRecipe.java", fileName: "BlueChefRecipe.java" },
      { relativePath: "src/test/BlueChefRecipeTest.java", fileName: "BlueChefRecipeTest.java" },
    ];
    expect(rankFileSearchHits([batch], "BlueChefRecipe.java").map((hit) => hit.fileName)).toEqual([
      "BlueChefRecipe.java",
      "BlueChefRecipeService.java",
      "BlueChefRecipeTest.java",
    ]);
    expect(rankFileSearchHits([batch], "BlueChefRecipe").map((hit) => hit.fileName)).toEqual([
      "BlueChefRecipe.java",
      "BlueChefRecipeService.java",
      "BlueChefRecipeTest.java",
    ]);
    expect(
      rankFileSearchHits(
        [
          [
            { relativePath: "foo.ts", fileName: "foo.ts" },
            { relativePath: "foo.test.ts", fileName: "foo.test.ts" },
          ],
        ],
        "foo.test.ts",
      )[0]!.fileName,
    ).toBe("foo.test.ts");
    expect(findFileNameMatchRanges("foo.test.ts", "foo.test.ts")).toEqual([{ start: 0, end: 11 }]);
  });

  it("keeps backend order for ties and interleaves repositories by per-repo rank", () => {
    const repoA = [
      { relativePath: "z/OrderA1.java", fileName: "OrderA1.java" },
      { relativePath: "a/OrderA2.java", fileName: "OrderA2.java" },
    ];
    const repoB = [
      { relativePath: "y/OrderB1.java", fileName: "OrderB1.java" },
      { relativePath: "b/OrderB2.java", fileName: "OrderB2.java" },
    ];
    expect(rankFileSearchHits([repoA, repoB], "Order").map((hit) => hit.fileName)).toEqual([
      "OrderA1.java",
      "OrderB1.java",
      "OrderA2.java",
      "OrderB2.java",
    ]);
  });

  it("flattens visible tree rows in screen order with parent links and loading states", () => {
    const scopeId = `${ENV}::/work/ba`;
    const rows = flattenVisibleTreeRows({
      scopeId,
      dirEntries: {
        [`${scopeId}::`]: [
          { path: "backend", kind: "directory" },
          { path: "empty", kind: "directory" },
          { path: "pending", kind: "directory" },
          { path: "README.md", kind: "file" },
        ],
        [`${scopeId}::backend`]: [{ path: "backend/OrderService.java", kind: "file" }],
        [`${scopeId}::empty`]: [],
      },
      expandedDirs: new Set([`${scopeId}::backend`, `${scopeId}::empty`, `${scopeId}::pending`]),
    });

    expect(
      rows.map((row) => ({
        path: row.path,
        parentPath: row.parentPath,
        depth: row.depth,
        loadingChildren: row.loadingChildren,
        emptyChildren: row.emptyChildren,
      })),
    ).toEqual([
      {
        path: "backend",
        parentPath: "",
        depth: 0,
        loadingChildren: false,
        emptyChildren: false,
      },
      {
        path: "backend/OrderService.java",
        parentPath: "backend",
        depth: 1,
        loadingChildren: false,
        emptyChildren: false,
      },
      {
        path: "empty",
        parentPath: "",
        depth: 0,
        loadingChildren: false,
        emptyChildren: true,
      },
      {
        path: "pending",
        parentPath: "",
        depth: 0,
        loadingChildren: true,
        emptyChildren: false,
      },
      {
        path: "README.md",
        parentPath: "",
        depth: 0,
        loadingChildren: false,
        emptyChildren: false,
      },
    ]);
  });

  it("builds a compacted filtered tree and computes ancestor directory paths", () => {
    const scopeId = `${ENV}::/work/ba`;
    expect(ancestorDirectoryPaths("backend/ba-auto-ship/src/main/java/OrderService.java")).toEqual([
      "backend",
      "backend/ba-auto-ship",
      "backend/ba-auto-ship/src",
      "backend/ba-auto-ship/src/main",
      "backend/ba-auto-ship/src/main/java",
    ]);

    const rows = buildFilteredTreeRows({
      scopeId,
      entries: [
        { path: "backend/ba-auto-ship/src/OrderService.java", kind: "file" },
        { path: "backend/ba-auto-ship/src/OrderTask.java", kind: "file" },
      ],
      collapsedKeys: new Set(),
      query: "Order",
    });

    expect(
      rows.map((r) => ({
        name: r.name,
        path: r.path,
        parentPath: r.parentPath,
        depth: r.depth,
        isMatch: r.isMatch,
      })),
    ).toEqual([
      {
        name: "backend/ba-auto-ship/src",
        path: "backend/ba-auto-ship/src",
        parentPath: "",
        depth: 0,
        isMatch: false,
      },
      {
        name: "OrderService.java",
        path: "backend/ba-auto-ship/src/OrderService.java",
        parentPath: "backend/ba-auto-ship/src",
        depth: 1,
        isMatch: true,
      },
      {
        name: "OrderTask.java",
        path: "backend/ba-auto-ship/src/OrderTask.java",
        parentPath: "backend/ba-auto-ship/src",
        depth: 1,
        isMatch: true,
      },
    ]);
  });

  it("filters scopes by name or path, orders selected first, and bounds visible header chips", () => {
    const rootAnnotations = new Map([
      [buildRepoScopeId(ENV, "/work/monorepo-root"), { deprioritized: true }],
    ]);
    const scopes = buildAvailableRepoScopes({
      projects: [
        { environmentId: ENV, title: "monorepo-root", workspaceRoot: "/work/monorepo-root" },
        { environmentId: ENV, title: "alpha-service", workspaceRoot: "/work/alpha-service" },
        { environmentId: ENV, title: "beta-service", workspaceRoot: "/work/beta-service" },
        { environmentId: ENV, title: "gamma-web", workspaceRoot: "/work/repos/gamma-web" },
        { environmentId: ENV, title: "delta-api", workspaceRoot: "/work/repos/delta-api" },
      ],
      pluginRepos: [],
      customRepos: [],
      rootAnnotations,
    });

    const selected = [
      `${ENV}::/work/repos/gamma-web`,
      `${ENV}::/work/repos/delta-api`,
      `${ENV}::/work/beta-service`,
      `${ENV}::/work/alpha-service`,
    ];

    const ordered = filterAndSortRepoScopes(scopes, [`${ENV}::/work/repos/gamma-web`], "");
    expect(ordered.map((s) => s.name)).toEqual([
      "gamma-web",
      "alpha-service",
      "beta-service",
      "delta-api",
      "monorepo-root",
    ]);

    const pathFiltered = filterAndSortRepoScopes(scopes, selected, "/work/repos/");
    expect(pathFiltered.map((s) => s.name)).toEqual(["delta-api", "gamma-web"]);

    const chips = partitionSelectedScopeChips(scopes, selected, 2);
    expect(chips.selectedScopes.map((s) => s.name)).toEqual([
      "alpha-service",
      "beta-service",
      "delta-api",
      "gamma-web",
    ]);
    expect(chips.visibleChips.map((s) => s.name)).toEqual(["alpha-service", "beta-service"]);
    expect(chips.overflowCount).toBe(2);
  });
});
