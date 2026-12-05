import { describe, expect, it } from "vite-plus/test";

import {
  filterCognitionByQuery,
  filterStructuredLessons,
  getLessonCardDisplay,
  parseGuardrailsDocument,
  parseLessonDocument,
  parseProfileDocument,
} from "./personalCognition.logic";
import type { PersonalLesson } from "./personalApiClient";

describe("parseProfileDocument", () => {
  it("extracts title, leading blockquote description, sections, and labeled items cleanly", () => {
    const markdown = [
      "# 个人画像与偏好 (Profile)",
      "",
      "> 记录长期稳定的沟通习惯、工作流偏好与技术环境特征。",
      "> 可随时手动编辑。",
      "",
      "## 当前重心",
      "",
      "- **主线项目**：推进 Personal Agent 认知视图。",
      "- **次要方向**:",
      "  - 优化长列表排版",
      "  - 补充浏览器测试",
      "- **重点文档：** 先看 `docs/design.md`。",
      "",
      "## 习惯与协作",
      "",
      "- 沟通风格：直接给结论，避免冗长铺垫。",
      "- Language: English for PRs and Chinese for discussions.",
      "- 参考 https://example.com/guide:8080 了解接口规范。",
      "- 这是一段非常长的前缀用来测试超过三十六个字符长度限制时不应该被拆分成标题标签：保留完整句子。",
      "",
      "### 补充表格",
      "",
      "| Tool | Role |",
      "| --- | --- |",
      "| `vp` | Build & test |",
      "",
      "```md",
      "## Not a section heading",
      "- Not a bullet item",
      "```",
    ].join("\n");

    const parsed = parseProfileDocument(markdown);

    expect(parsed.isEmpty).toBe(false);
    expect(parsed.title).toBe("个人画像与偏好 (Profile)");
    expect(parsed.description).toBe(
      "记录长期稳定的沟通习惯、工作流偏好与技术环境特征。\n可随时手动编辑。",
    );
    expect(parsed.sections).toHaveLength(2);

    const focus = parsed.sections[0]!;
    expect(focus.title).toBe("当前重心");
    expect(focus.items).toHaveLength(3);
    expect(focus.items[0]).toMatchObject({
      label: "主线项目",
      body: "推进 Personal Agent 认知视图。",
    });
    expect(focus.items[1]).toMatchObject({
      label: "次要方向",
      body: "- 优化长列表排版\n- 补充浏览器测试",
    });
    expect(focus.items[2]).toMatchObject({
      label: "重点文档",
      body: "先看 `docs/design.md`。",
    });
    expect(focus.extraMarkdown).toBe("");

    const habits = parsed.sections[1]!;
    expect(habits.title).toBe("习惯与协作");
    expect(habits.items).toHaveLength(4);
    expect(habits.items[0]).toMatchObject({
      label: "沟通风格",
      body: "直接给结论，避免冗长铺垫。",
    });
    expect(habits.items[1]).toMatchObject({
      label: "Language",
      body: "English for PRs and Chinese for discussions.",
    });
    // URL should not trigger a false label split
    expect(habits.items[2]?.label).toBeUndefined();
    expect(habits.items[2]?.body).toBe("参考 https://example.com/guide:8080 了解接口规范。");
    // Prefix > 36 chars should not trigger a false label split
    expect(habits.items[3]?.label).toBeUndefined();
    expect(habits.items[3]?.body).toContain("保留完整句子");
    // Non-list blocks (nested heading, table, fenced code block) are preserved
    expect(habits.extraMarkdown).toContain("### 补充表格");
    expect(habits.extraMarkdown).toContain("| `vp` | Build & test |");
    expect(habits.extraMarkdown).toContain("## Not a section heading");
  });

  it("preserves unstructured profile content without headings and marks empty docs as empty", () => {
    expect(parseProfileDocument("   \n\n ").isEmpty).toBe(true);
    expect(parseProfileDocument("# Profile\n\n> Only header").isEmpty).toBe(true);

    const plain = parseProfileDocument("Just a plain paragraph about preferences.");
    expect(plain.isEmpty).toBe(false);
    expect(plain.sections).toHaveLength(1);
    expect(plain.sections[0]?.title).toBe("");
    expect(plain.sections[0]?.extraMarkdown).toBe("Just a plain paragraph about preferences.");
  });

  it("keeps indented headings and fenced code blocks inside list items without splitting sections or items", () => {
    const markdown = [
      "# Profile",
      "",
      "## Notes",
      "",
      "- First multiline note",
      "  ## Indented heading inside note",
      "  Body under indented heading",
      "",
      "  ## Second indented heading after blank line",
      "  Still part of first note",
      "- ```md",
      "  ## Heading inside first-line fence",
      "  - Bullet inside first-line fence",
      "  ```",
      "- Note with indented tilde fence:",
      "  ~~~~txt",
      "  ~~~",
      "  ## Heading inside tilde fence",
      "  - Bullet inside tilde fence",
      "  ~~~~",
      "",
      "## Next Section",
      "",
      "- Top-level item in next section",
    ].join("\n");

    const parsed = parseProfileDocument(markdown);
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections[0]?.title).toBe("Notes");
    expect(parsed.sections[0]?.items).toHaveLength(3);
    expect(parsed.sections[0]?.items[0]?.body).toContain("## Indented heading inside note");
    expect(parsed.sections[0]?.items[0]?.body).toContain(
      "## Second indented heading after blank line",
    );
    expect(parsed.sections[0]?.items[1]?.label).toBeUndefined();
    expect(parsed.sections[0]?.items[1]?.body).toContain("## Heading inside first-line fence");
    expect(parsed.sections[0]?.items[1]?.body).toContain("- Bullet inside first-line fence");
    expect(parsed.sections[0]?.items[2]?.label).toBe("Note with indented tilde fence");
    expect(parsed.sections[0]?.items[2]?.body).toContain("## Heading inside tilde fence");
    expect(parsed.sections[0]?.items[2]?.body).toContain("- Bullet inside tilde fence");
    expect(parsed.sections[1]?.title).toBe("Next Section");
    expect(parsed.sections[1]?.items).toHaveLength(1);
  });

  it("does not split colons inside markdown links, reference links, inline code, or autolinks and extracts reference definitions", () => {
    const markdown = [
      "# Profile",
      "",
      "## Links",
      "",
      "- [Runbook: build](https://example.com/build)",
      "- [说明：构建](https://example.com/zh-build)",
      "- [API Guide: v2][api-ref] covers auth",
      "- `timeout: 30s` should stay intact",
      "- <https://status.example.com> tracks outages",
      "- <mailto:ops@example.com> receives alerts",
      "",
      "```md",
      "[fenced-ref]: https://example.com/fenced",
      "```",
      "",
      "[api-ref]: https://example.com/api-v2",
    ].join("\n");

    const parsed = parseProfileDocument(markdown);
    expect(parsed.linkDefinitions).toBe("[api-ref]: https://example.com/api-v2");
    expect(parsed.sections).toHaveLength(1);
    const items = parsed.sections[0]!.items;
    expect(items).toHaveLength(6);
    for (const item of items) {
      expect(item.label).toBeUndefined();
    }
    expect(items[0]?.body).toBe("[Runbook: build](https://example.com/build)");
    expect(items[1]?.body).toBe("[说明：构建](https://example.com/zh-build)");
    expect(items[2]?.body).toBe("[API Guide: v2][api-ref] covers auth");
    expect(items[3]?.body).toBe("`timeout: 30s` should stay intact");
    expect(items[4]?.body).toBe("<https://status.example.com> tracks outages");
    expect(items[5]?.body).toBe("<mailto:ops@example.com> receives alerts");
    // Top-level link definition is omitted from visible extraMarkdown, while fenced example remains
    expect(parsed.sections[0]?.extraMarkdown).not.toContain("[api-ref]:");
    expect(parsed.sections[0]?.extraMarkdown).toContain("[fenced-ref]: https://example.com/fenced");
  });
});

describe("parseGuardrailsDocument", () => {
  it("parses active and expired pause rules strictly in UTC, leaves invalid pause lines as normal rules, and skips fenced examples", () => {
    const markdown = [
      "# 个人红线 (Guardrails)",
      "",
      "> 优先级最高，任何任务都必须遵守。",
      "",
      "## 默认红线",
      "",
      "1. **后台自主与对外边界**：严禁 `git push` 或发送外部消息。",
      "2. **主会话对外确认**：不可逆操作前必须完整预览。",
      "- Never auto-close production incident alerts.",
      '- Pause: blueapron-project until 2026-12-10 (said 2026-12-05: "this week")',
      "- Pause: old-scope until 2026-12-01",
      "Pause: all",
      "- Pause: deploy until tomorrow",
      "- Pause: bad-date until 2026-02-30",
      "- Pause example inside list:",
      "  ```txt",
      "  - Pause: list-fenced until 2099-01-01",
      "  ```",
      "",
      "```txt",
      "- Pause: fenced-scope until 2099-01-01",
      "```",
    ].join("\n");

    const now = new Date("2026-12-05T12:00:00.000Z");
    const parsed = parseGuardrailsDocument(markdown, now);

    expect(parsed.isEmpty).toBe(false);
    expect(parsed.title).toBe("个人红线 (Guardrails)");
    expect(parsed.description).toBe("优先级最高，任何任务都必须遵守。");

    expect(parsed.pauseRules).toHaveLength(3);
    expect(parsed.pauseRules[0]).toMatchObject({
      scope: "blueapron-project",
      until: "2026-12-10",
      note: '(said 2026-12-05: "this week")',
      isActive: true,
    });
    expect(parsed.pauseRules[1]).toMatchObject({
      scope: "old-scope",
      until: "2026-12-01",
      isActive: false,
    });
    expect(parsed.pauseRules[2]).toMatchObject({
      scope: "all",
      isActive: true,
    });
    expect(parsed.pauseRules[2]?.until).toBeUndefined();

    expect(parsed.sections).toHaveLength(1);
    const defaultSection = parsed.sections[0]!;
    expect(defaultSection.title).toBe("默认红线");
    // Invalid pause syntax & invalid calendar date remain normal guardrail rules
    expect(defaultSection.rules).toHaveLength(6);
    expect(defaultSection.rules[0]).toMatchObject({
      index: 1,
      title: "后台自主与对外边界",
      body: "严禁 `git push` 或发送外部消息。",
    });
    expect(defaultSection.rules[1]).toMatchObject({
      index: 2,
      title: "主会话对外确认",
      body: "不可逆操作前必须完整预览。",
    });
    expect(defaultSection.rules[2]?.index).toBeUndefined();
    expect(defaultSection.rules[2]?.body).toBe("Never auto-close production incident alerts.");
    expect(defaultSection.rules[3]?.raw).toBe("- Pause: deploy until tomorrow");
    expect(defaultSection.rules[4]?.raw).toBe("- Pause: bad-date until 2026-02-30");
    expect(defaultSection.rules[5]?.body).toContain("- Pause: list-fenced until 2099-01-01");
    // Fenced Pause line stayed intact in extraMarkdown rather than becoming a pause rule
    expect(defaultSection.extraMarkdown).toContain("- Pause: fenced-scope until 2099-01-01");
  });

  it("evaluates Pause until expiry strictly against UTC end-of-day", () => {
    const markdown = "- Pause: deploy until 2026-12-05";

    const beforeUtcEnd = parseGuardrailsDocument(markdown, new Date("2026-12-05T23:30:00.000Z"));
    expect(beforeUtcEnd.pauseRules).toHaveLength(1);
    expect(beforeUtcEnd.pauseRules[0]?.isActive).toBe(true);

    const afterUtcEnd = parseGuardrailsDocument(markdown, new Date("2026-12-06T00:01:00.000Z"));
    expect(afterUtcEnd.pauseRules).toHaveLength(1);
    expect(afterUtcEnd.pauseRules[0]?.isActive).toBe(false);
  });
});

describe("parseLessonDocument", () => {
  it("extracts dates, bold/plain titles, sections, and preserves fallback markdown", () => {
    const markdown = [
      "# 全局经验与教训 (Global Lessons)",
      "",
      "> 记录跨项目可复用的踩坑经验。",
      "",
      "- **Redis latency triage** [2026-11-28]: Always check connection pool saturation first.",
      "- [2026-11-29] **Kibana retention**：超出 7 天日志改走 Datadog。",
      "- **Worktree cleanup (2026-11-30)**: Remove stale lockfiles before rebase.",
      "- Plain lesson without title (2026-12-01)",
      "- Retry policy: Back off exponentially on 429 responses.",
      "",
      "## 补充说明",
      "",
      "Unstructured note paragraph preserved in fallback.",
    ].join("\n");

    const parsed = parseLessonDocument("global", markdown);

    expect(parsed.scope).toBe("global");
    expect(parsed.title).toBe("全局经验与教训 (Global Lessons)");
    expect(parsed.description).toBe("记录跨项目可复用的踩坑经验。");
    expect(parsed.items).toHaveLength(5);
    expect(parsed.itemCount).toBe(7);

    expect(parsed.items[0]).toMatchObject({
      title: "Redis latency triage",
      date: "2026-11-28",
      body: "Always check connection pool saturation first.",
    });
    expect(parsed.items[1]).toMatchObject({
      title: "Kibana retention",
      date: "2026-11-29",
      body: "超出 7 天日志改走 Datadog。",
    });
    expect(parsed.items[2]).toMatchObject({
      title: "Worktree cleanup",
      date: "2026-11-30",
      body: "Remove stale lockfiles before rebase.",
    });
    expect(parsed.items[3]).toMatchObject({
      date: "2026-12-01",
      body: "Plain lesson without title",
    });
    expect(parsed.items[3]?.title).toBeUndefined();
    expect(parsed.items[4]).toMatchObject({
      title: "Retry policy",
      body: "Back off exponentially on 429 responses.",
    });
    expect(parsed.extraMarkdown).toContain("## 补充说明");
    expect(parsed.extraMarkdown).toContain("Unstructured note paragraph preserved in fallback.");
  });

  it("falls back to non-empty block count when lesson document has no list items", () => {
    const unstructured = parseLessonDocument(
      "ct-studio",
      "# 项目经验\n\nFirst paragraph.\n\nSecond paragraph.",
    );
    expect(unstructured.items).toHaveLength(0);
    expect(unstructured.itemCount).toBe(2);
    expect(unstructured.isEmpty).toBe(false);
  });

  it("preserves markdown links with colons and reference-style links in lessons", () => {
    const markdown = [
      "# Lessons",
      "",
      "- [Runbook: build](https://example.com/build) must run before release",
      "- [说明：构建](https://example.com/zh) 发布前检查",
      "- [Release checklist: v3][rel-v3] covers rollback",
      "- `port: 5432` conflicts with local Postgres",
      "",
      "[rel-v3]: https://example.com/release-v3",
    ].join("\n");

    const parsed = parseLessonDocument("global", markdown);
    expect(parsed.linkDefinitions).toBe("[rel-v3]: https://example.com/release-v3");
    expect(parsed.extraMarkdown).toBe("");
    expect(parsed.items).toHaveLength(4);
    for (const item of parsed.items) {
      expect(item.title).toBeUndefined();
    }
    expect(parsed.items[0]?.body).toBe(
      "[Runbook: build](https://example.com/build) must run before release",
    );
    expect(parsed.items[1]?.body).toBe("[说明：构建](https://example.com/zh) 发布前检查");
    expect(parsed.items[2]?.body).toBe("[Release checklist: v3][rel-v3] covers rollback");
    expect(parsed.items[3]?.body).toBe("`port: 5432` conflicts with local Postgres");
  });
});

describe("filterCognitionByQuery", () => {
  const snapshot = {
    profile: parseProfileDocument(
      "# Profile\n\n## 当前重心\n- **主线**：打磨 Personal Agent\n- **次要**：清理脚本\n\n## 沟通\n- 偏好简洁中文结论",
    ),
    guardrails: parseGuardrailsDocument(
      "# Guardrails\n\n1. **对外边界**：禁止自动 `git push`\n- Pause: ct-studio until 2026-12-20",
      new Date(2026, 11, 5),
    ),
    lessons: [
      parseLessonDocument(
        "global",
        "# Global\n- **Redis pool** [2026-11-28]: Check max clients.\n- **Git push** [2026-11-29]: Always confirm first.",
      ),
      parseLessonDocument(
        "ct-studio",
        "# ct-studio\n- **BigQuery** [2026-12-01]: Use query-dw skill.\n- **Redis cache** [2026-12-02]: Flush local Redis before replay.",
      ),
    ],
  };

  it("returns full counts when query is blank", () => {
    const result = filterCognitionByQuery(snapshot, "   ");
    expect(result.isFiltering).toBe(false);
    expect(result.lessons.map((l) => [l.document.scope, l.matchCount, l.totalCount])).toEqual([
      ["global", 2, 2],
      ["ct-studio", 2, 2],
    ]);
  });

  it("filters case-insensitively across profile, guardrails, and lesson scopes with per-scope counts", () => {
    const result = filterCognitionByQuery(snapshot, "REDIS");
    expect(result.isFiltering).toBe(true);
    expect(result.profileMatchCount).toBe(0);
    expect(result.guardrailsMatchCount).toBe(0);
    expect(result.lessons.map((l) => [l.document.scope, l.matchCount, l.totalCount])).toEqual([
      ["global", 1, 2],
      ["ct-studio", 1, 2],
    ]);
    expect(result.totalMatches).toBe(2);
  });

  it("matches pause rules and guardrail rules cleanly", () => {
    const pauseResult = filterCognitionByQuery(snapshot, "ct-studio");
    expect(pauseResult.guardrails.pauseRules).toHaveLength(1);
    expect(pauseResult.guardrailsMatchCount).toBe(1);

    const pushResult = filterCognitionByQuery(snapshot, "git push");
    expect(pushResult.guardrails.sections[0]?.rules).toHaveLength(1);
    expect(pushResult.lessons[0]?.matchCount).toBe(1);
    expect(pushResult.lessons[1]?.matchCount).toBe(0);
  });

  it("reports zero total matches when query matches nothing", () => {
    const empty = filterCognitionByQuery(snapshot, "nonexistent-keyword-xyz");
    expect(empty.isFiltering).toBe(true);
    expect(empty.totalMatches).toBe(0);
    expect(empty.profile.isEmpty).toBe(true);
    expect(empty.guardrails.isEmpty).toBe(true);
  });

  it("keeps matchCount <= totalCount for mixed list + extra block lessons and searches document descriptions", () => {
    const mixedSnapshot = {
      profile: parseProfileDocument(
        "# Profile\n\n> Long-term communication habits.\n\n## Focus\n- Primary track",
      ),
      guardrails: parseGuardrailsDocument(
        "# Guardrails\n\n> Non-negotiable deployment rules.\n\n- Never force push",
        new Date("2026-12-05T12:00:00.000Z"),
      ),
      lessons: [
        parseLessonDocument(
          "mixed",
          [
            "# Mixed",
            "",
            "> Incident postmortem archive.",
            "",
            "- Single list lesson about caching",
            "",
            "Extra paragraph one mentioning needle.",
            "",
            "Extra paragraph two mentioning needle.",
          ].join("\n"),
        ),
      ],
    };

    const extraMatches = filterCognitionByQuery(mixedSnapshot, "needle");
    expect(extraMatches.lessons[0]?.totalCount).toBe(3);
    expect(extraMatches.lessons[0]?.matchCount).toBe(2);
    expect(extraMatches.lessons[0]!.matchCount).toBeLessThanOrEqual(
      extraMatches.lessons[0]!.totalCount,
    );

    const profileDescMatch = filterCognitionByQuery(mixedSnapshot, "communication habits");
    expect(profileDescMatch.profileDescriptionMatched).toBe(true);
    expect(profileDescMatch.profileMatchCount).toBeGreaterThan(0);
    expect(profileDescMatch.profile.sections).toHaveLength(1);

    const guardrailsDescMatch = filterCognitionByQuery(mixedSnapshot, "non-negotiable");
    expect(guardrailsDescMatch.guardrailsDescriptionMatched).toBe(true);
    expect(guardrailsDescMatch.guardrailsMatchCount).toBeGreaterThan(0);
    expect(guardrailsDescMatch.guardrails.sections).toHaveLength(1);

    const lessonDescMatch = filterCognitionByQuery(mixedSnapshot, "postmortem archive");
    expect(lessonDescMatch.lessons[0]?.descriptionMatched).toBe(true);
    expect(lessonDescMatch.lessons[0]?.matchCount).toBe(3);
    expect(lessonDescMatch.lessons[0]?.totalCount).toBe(3);
  });
});

describe("structured lessons grouping and filtering", () => {
  const sampleItems: ReadonlyArray<PersonalLesson> = [
    {
      id: "l-1",
      scope: "global",
      title: "Redis connection pool",
      body: "Inspect maxclients before scaling.",
      keywords: ["redis", "pool"],
      source: "user",
      status: "active",
      hitCount: 4,
      lastHitAt: "2026-12-04T10:00:00.000Z",
      sourceThreadIds: [],
      createdAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
    },
    {
      id: "l-2",
      scope: "global",
      title: "Old deployment note",
      body: "Deprecated checklist.",
      keywords: ["deploy"],
      source: "reflection",
      status: "archived",
      hitCount: 0,
      lastHitAt: null,
      sourceThreadIds: [],
      createdAt: "2026-09-01T10:00:00.000Z",
      updatedAt: "2026-09-01T10:00:00.000Z",
    },
    {
      id: "l-3",
      scope: "ct-studio",
      title: "BigQuery WBR query",
      body: "Use query-dw for multi-month metrics.",
      keywords: ["bigquery", "wbr"],
      source: "agent",
      status: "active",
      hitCount: 1,
      lastHitAt: "2026-12-02T10:00:00.000Z",
      sourceThreadIds: [],
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-02T10:00:00.000Z",
    },
  ];

  it("groups by scope (global first) with active/archived counts and filters by title, body, keywords, and scope", () => {
    const unfiltered = filterStructuredLessons(sampleItems, "");
    expect(unfiltered.isFiltering).toBe(false);
    expect(unfiltered.scopes.map((g) => [g.scope, g.activeCount, g.archivedCount])).toEqual([
      ["global", 1, 1],
      ["ct-studio", 1, 0],
    ]);

    // Filter active lessons by keyword
    const byKeyword = filterStructuredLessons(sampleItems, "wbr");
    expect(byKeyword.isFiltering).toBe(true);
    expect(byKeyword.activeMatchCount).toBe(1);
    expect(byKeyword.archivedMatchCount).toBe(0);
    expect(
      byKeyword.scopes.find((g) => g.scope === "ct-studio")?.activeItems.map((i) => i.id),
    ).toEqual(["l-3"]);
    expect(byKeyword.scopes.find((g) => g.scope === "global")?.activeMatchCount).toBe(0);

    // Filter matches archived lessons too
    const byArchived = filterStructuredLessons(sampleItems, "deploy");
    expect(byArchived.archivedMatchCount).toBe(1);
    expect(
      byArchived.scopes.find((g) => g.scope === "global")?.archivedItems.map((i) => i.id),
    ).toEqual(["l-2"]);
  });
});

describe("getLessonCardDisplay", () => {
  it("hides duplicate body when body equals title", () => {
    expect(getLessonCardDisplay("始终使用只读查询", "始终使用只读查询")).toEqual({
      showTitle: true,
      title: "始终使用只读查询",
      body: "",
    });
  });

  it("strips repeated full-width, half-width, or bold colon title prefix from body", () => {
    expect(
      getLessonCardDisplay(
        "Personal Agent 安全边界",
        "Personal Agent 安全边界：由 Runner 和存储层强制落实体验与架构红线。",
      ),
    ).toEqual({
      showTitle: true,
      title: "Personal Agent 安全边界",
      body: "由 Runner 和存储层强制落实体验与架构红线。",
    });
    expect(
      getLessonCardDisplay(
        "Agent-first 信任边界",
        "**Agent-first 信任边界** [2026-11-28]：人工介入聚焦意图与验收标准锁定。",
      ),
    ).toEqual({
      showTitle: true,
      title: "Agent-first 信任边界",
      body: "人工介入聚焦意图与验收标准锁定。",
    });
  });

  it("suppresses truncated pseudo-title but preserves normal short titles whose words open the body", () => {
    expect(
      getLessonCardDisplay(
        "UAT 刷新 blueapron-product MongoDB 若未同步清理…",
        "UAT 刷新 `blueapron-product` MongoDB 若未同步清理 `ba_auto_ship` MySQL 会抛 NPE。",
      ),
    ).toEqual({
      showTitle: false,
      title: "UAT 刷新 blueapron-product MongoDB 若未同步清理…",
      body: "UAT 刷新 `blueapron-product` MongoDB 若未同步清理 `ba_auto_ship` MySQL 会抛 NPE。",
    });

    // Normal short title naturally opening a prose sentence must NOT be hidden
    expect(
      getLessonCardDisplay(
        "React StrictMode",
        "React StrictMode 在开发环境会执行两次 effect 以暴露副作用清理缺失。",
      ),
    ).toEqual({
      showTitle: true,
      title: "React StrictMode",
      body: "React StrictMode 在开发环境会执行两次 effect 以暴露副作用清理缺失。",
    });
  });

  it("keeps distinct title and body untouched", () => {
    expect(
      getLessonCardDisplay("macOS 息屏断连", "先查 `pmset` 确认 `networkoversleep` 设置。"),
    ).toEqual({
      showTitle: true,
      title: "macOS 息屏断连",
      body: "先查 `pmset` 确认 `networkoversleep` 设置。",
    });
  });
});
