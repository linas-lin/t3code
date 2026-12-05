import { assert, describe, it } from "@effect/vitest";

import {
  DEFAULT_PERSONAL_CONTEXT_MAX_BYTES,
  DEFAULT_READ_ONLY_PREFERENCES_MAX_BYTES,
  buildLessonsIndex,
  buildPersonalContextBlock,
  buildPersonalContextBlockDetailed,
  buildReadOnlyPreferencesBlock,
  parseProactivePauseRules,
  selectActiveWorkingItems,
  selectRelevantLessons,
} from "./personalContext.ts";
import { DEFAULT_GUARDRAILS_TEMPLATE } from "./personalGuardrails.ts";
import type { PersonalLesson, WorkingItem } from "./personalTypes.ts";

const makeLesson = (overrides: Partial<PersonalLesson> = {}): PersonalLesson => ({
  id: "l-1",
  scope: "global",
  title: "Default lesson title",
  body: "Default lesson body",
  keywords: [],
  source: "user",
  status: "active",
  hitCount: 0,
  lastHitAt: null,
  sourceThreadIds: [],
  createdAt: "2026-11-20T08:00:00.000Z",
  updatedAt: "2026-11-20T08:00:00.000Z",
  ...overrides,
});

const makeWorkingItem = (overrides: Partial<WorkingItem> = {}): WorkingItem => ({
  id: "w-1",
  priority: "medium",
  scope: "global",
  reminded: false,
  status: "open",
  expiresAt: null,
  remindAt: null,
  sourceThreadIds: ["t-1"],
  createdAt: "2026-11-26T08:00:00.000Z",
  updatedAt: "2026-11-26T09:00:00.000Z",
  summary: "默认待跟进事项",
  ...overrides,
});

describe("personalContext", () => {
  it("returns empty string when thread is opted out", () => {
    const block = buildPersonalContextBlock({
      input: {
        threadId: "t-optout",
        projectSlug: "t3code",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: true,
      guardrails: "- 红线 1",
      profile: "- 偏好 1",
      workingItems: [makeWorkingItem({ priority: "high" })],
    });
    assert.strictEqual(block, "");
  });

  it("includes protocol, all 5 native tool names, guardrails, profile, and <=2 contextual working items (excluding high/timed banner items)", () => {
    const items: ReadonlyArray<WorkingItem> = [
      makeWorkingItem({ id: "w-low", priority: "low", summary: "低优先级任务" }),
      makeWorkingItem({ id: "w-high-1", priority: "high", summary: "高优先级任务一" }),
      makeWorkingItem({
        id: "w-med-proj",
        priority: "medium",
        scope: "t3code",
        summary: "项目相关中优先级任务",
      }),
      makeWorkingItem({
        id: "w-med-global",
        priority: "medium",
        scope: "global",
        summary: "全局中优先级任务",
      }),
      makeWorkingItem({
        id: "w-med-reminded",
        priority: "medium",
        reminded: true,
        summary: "已提醒不应再注入",
      }),
      makeWorkingItem({
        id: "w-med-done",
        priority: "medium",
        status: "done",
        summary: "已完成不应注入",
      }),
      makeWorkingItem({
        id: "w-med-expired",
        priority: "medium",
        expiresAt: "2026-11-26T09:59:59.000Z",
        summary: "已过期不应注入",
      }),
    ];

    const selected = selectActiveWorkingItems(items, "t3code", "2026-11-26T10:00:00.000Z");
    assert.deepStrictEqual(
      selected.map((item) => item.id),
      ["w-med-proj", "w-med-global"],
    );

    const block = buildPersonalContextBlock({
      input: {
        threadId: "t-1",
        projectSlug: "t3code",
        projectTitle: "T3 Code",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "# Guardrails\n- 严禁未经确认执行 git push",
      profile: "# Profile\n- 回复直接给结论",
      workingItems: items,
    });

    assert.isTrue(block.startsWith("<personal_context>\n"));
    assert.isTrue(block.endsWith("\n</personal_context>"));
    assert.include(block, "P.S.");
    assert.include(block, "界面提醒横幅");
    assert.notInclude(block, "或为 high 且未提醒");
    assert.include(block, "质疑确认");
    assert.include(block, "回复前先调 personal_memory_note");
    assert.include(block, "覆盖旧偏好");
    assert.include(block, "personal_memory_search");
    assert.include(block, "personal_memory_note");
    assert.include(block, "personal_working_update");
    assert.include(block, "personal_thread_privacy");
    assert.include(block, "personal_reflect_now");
    assert.include(block, "w-med-proj");
    assert.include(block, "w-med-global");
    assert.notInclude(block, "w-high-1");
    assert.notInclude(block, "w-low");
    assert.notInclude(block, "w-med-reminded");
    assert.notInclude(block, "w-med-done");
    assert.notInclude(block, "w-med-expired");
    assert.isAtMost(Buffer.byteLength(block, "utf8"), DEFAULT_PERSONAL_CONTEXT_MAX_BYTES);
  });

  it("isolates medium/low items by project and excludes high-priority items owned by UI banner", () => {
    const items: ReadonlyArray<WorkingItem> = [
      makeWorkingItem({
        id: "w-proj-a-med",
        priority: "medium",
        scope: "project-a",
        summary: "仅属于 project-a 的中优事项",
      }),
      makeWorkingItem({
        id: "w-proj-b-med",
        priority: "medium",
        scope: "project-b",
        summary: "仅属于 project-b 的中优事项",
      }),
      makeWorkingItem({
        id: "w-proj-b-high",
        priority: "high",
        scope: "project-b",
        summary: "由顶部提醒横幅承接的 project-b 高优事项",
      }),
      makeWorkingItem({
        id: "w-proj-a-high",
        priority: "high",
        scope: "project-a",
        summary: "由顶部提醒横幅承接的 project-a 高优事项",
      }),
      makeWorkingItem({
        id: "w-global",
        priority: "medium",
        scope: "global",
        summary: "全局可见事项",
      }),
    ];

    const forA = buildPersonalContextBlock({
      input: {
        threadId: "t-a",
        projectSlug: "project-a",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "",
      profile: "",
      workingItems: items,
    });
    assert.notInclude(forA, "w-proj-b-high");
    assert.notInclude(forA, "w-proj-a-high");
    assert.include(forA, "w-proj-a-med");
    assert.include(forA, "w-global");
    assert.notInclude(forA, "w-proj-b-med");

    const pausedA = buildPersonalContextBlock({
      input: {
        threadId: "t-a-paused-a",
        projectSlug: "project-a",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "- Pause: project-a until 2026-12-01",
      profile: "",
      workingItems: items,
    });
    assert.notInclude(pausedA, "w-proj-a-med");
    assert.include(pausedA, "w-global");

    const withoutProject = buildPersonalContextBlock({
      input: {
        threadId: "t-none",
        projectSlug: null,
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "",
      profile: "",
      workingItems: items,
    });
    assert.notInclude(withoutProject, "w-proj-b-high");
    assert.notInclude(withoutProject, "w-proj-a-high");
    assert.include(withoutProject, "w-global");
    assert.notInclude(withoutProject, "w-proj-a-med");
    assert.notInclude(withoutProject, "w-proj-b-med");
  });

  it("strictly enforces the UTF-8 byte ceiling (default 8000B and custom tight budgets)", () => {
    assert.strictEqual(DEFAULT_PERSONAL_CONTEXT_MAX_BYTES, 8000);
    const hugeGuardrails = Array.from(
      { length: 80 },
      (_, idx) => `- 红线规则 #${idx + 1}：严禁在未确认情况下执行外部可见变更或泄露敏感凭据。`,
    ).join("\n");
    const hugeProfile = Array.from(
      { length: 80 },
      (_, idx) => `- 偏好条目 #${idx + 1}：使用中文简洁叙述 🚀，关键专有名词保持英文原词。`,
    ).join("\n");
    const hugeWorking = [
      makeWorkingItem({
        id: "w-long-1",
        priority: "medium",
        summary: "跟进超长待办事项 ".repeat(40),
      }),
      makeWorkingItem({
        id: "w-long-2",
        priority: "medium",
        summary: "第二条超长待办事项 ".repeat(40),
      }),
    ];

    const defaultBlock = buildPersonalContextBlock({
      input: {
        threadId: "t-huge",
        projectSlug: "t3code",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: hugeGuardrails,
      profile: hugeProfile,
      workingItems: hugeWorking,
    });
    assert.isAtMost(Buffer.byteLength(defaultBlock, "utf8"), DEFAULT_PERSONAL_CONTEXT_MAX_BYTES);
    assert.isTrue(defaultBlock.startsWith("<personal_context>\n"));
    assert.isTrue(defaultBlock.endsWith("\n</personal_context>"));
    assert.notInclude(defaultBlock, "\uFFFD");

    for (const budget of [1200, 500, 120, 48, 40, 32, 20, 0]) {
      const tightBlock = buildPersonalContextBlock({
        input: {
          threadId: "t-tight",
          projectSlug: "t3code",
          nowIso: "2026-11-26T10:00:00.000Z",
          maxBytes: budget,
        },
        isOptOut: false,
        guardrails: hugeGuardrails,
        profile: hugeProfile,
        workingItems: hugeWorking,
      });
      assert.isAtMost(Buffer.byteLength(tightBlock, "utf8"), budget, `expected <= ${budget} bytes`);
      assert.notInclude(tightBlock, "\uFFFD");
      if (tightBlock.length > 0) {
        assert.isTrue(
          tightBlock.startsWith("<personal_context>\n"),
          `expected opening tag for budget ${budget}`,
        );
        assert.isTrue(
          tightBlock.endsWith("\n</personal_context>"),
          `expected closing tag for budget ${budget}`,
        );
      }
    }
  });

  it("clamps overly long projectTitle (>3000B) so protocol, tools, and memory sections are never crowded out", () => {
    const hugeTitle = "超长项目标题-ProjectTitle-".repeat(180); // > 4000 UTF-8 bytes
    assert.isAbove(Buffer.byteLength(hugeTitle, "utf8"), 3000);

    const block = buildPersonalContextBlock({
      input: {
        threadId: "t-long-title",
        projectSlug: "t3code",
        projectTitle: hugeTitle,
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "- 严禁未确认执行 force push",
      profile: "- 回复直接给结论",
      workingItems: [makeWorkingItem({ id: "w-1", priority: "medium", summary: "检查发布流程" })],
    });

    assert.isTrue(block.startsWith("<personal_context>\n[发言协议]\n"));
    assert.isTrue(block.endsWith("\n</personal_context>"));
    assert.isAtMost(Buffer.byteLength(block, "utf8"), DEFAULT_PERSONAL_CONTEXT_MAX_BYTES);
    assert.include(block, "[发言协议]");
    assert.include(block, "personal_memory_search");
    assert.include(block, "[红线 Guardrails]");
    assert.include(block, "严禁未确认执行 force push");
    assert.include(block, "[待跟进 Working]");
    assert.include(block, "w-1");
    assert.include(block, "[偏好 Profile]");
    assert.include(block, "回复直接给结论");

    const projectMetaLine = block.split("\n").find((line) => line.startsWith("[当前项目] "));
    assert.isDefined(projectMetaLine);
    assert.isAtMost(Buffer.byteLength(projectMetaLine!, "utf8"), 200);
    assert.include(projectMetaLine!, "(t3code)");
  });

  it("returns empty string for tiny maxBytes instead of emitting malformed unclosed XML", () => {
    for (const tinyBudget of [0, 10, 20, 39, 40, 47]) {
      const block = buildPersonalContextBlock({
        input: {
          threadId: "t-tiny",
          projectSlug: "t3code",
          projectTitle: "T3 Code",
          nowIso: "2026-11-26T10:00:00.000Z",
          maxBytes: tinyBudget,
        },
        isOptOut: false,
        guardrails: "- 红线",
        profile: "- 偏好",
        workingItems: [makeWorkingItem({ priority: "high" })],
      });
      assert.strictEqual(block, "", `expected empty string for maxBytes=${tinyBudget}`);
    }

    const minimalValid = buildPersonalContextBlock({
      input: {
        threadId: "t-min-valid",
        projectSlug: "t3code",
        nowIso: "2026-11-26T10:00:00.000Z",
        maxBytes: 48,
      },
      isOptOut: false,
      guardrails: "- 红线",
      profile: "- 偏好",
      workingItems: [],
    });
    assert.isTrue(minimalValid.startsWith("<personal_context>\n"));
    assert.isTrue(minimalValid.endsWith("\n</personal_context>"));
    assert.isAtMost(Buffer.byteLength(minimalValid, "utf8"), 48);
  });

  it("prioritizes Guardrails ahead of Working and Profile under tight budgets", () => {
    const guardrails = "- 必须保留的最高优先级红线规则：绝不自动执行 git push 或删除生产数据。";
    const hugeWorking = [
      makeWorkingItem({
        id: "w-huge-1",
        priority: "medium",
        summary: "超长待跟进事项一 ".repeat(60),
      }),
      makeWorkingItem({
        id: "w-huge-2",
        priority: "medium",
        summary: "超长待跟进事项二 ".repeat(60),
      }),
    ];
    const hugeProfile = Array.from(
      { length: 30 },
      (_, idx) => `- 偏好条目 #${idx + 1}：输出使用中文并附带文件路径。`,
    ).join("\n");

    const normalBlock = buildPersonalContextBlock({
      input: {
        threadId: "t-priority-order",
        projectSlug: "t3code",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails,
      profile: hugeProfile,
      workingItems: hugeWorking,
    });

    const guardrailsIdx = normalBlock.indexOf("[红线 Guardrails]");
    const workingIdx = normalBlock.indexOf("[待跟进 Working]");
    const profileIdx = normalBlock.indexOf("[偏好 Profile]");
    assert.isAbove(guardrailsIdx, -1);
    assert.isAbove(workingIdx, guardrailsIdx);
    assert.isAbove(profileIdx, workingIdx);
    assert.include(normalBlock, "必须保留的最高优先级红线规则");

    // Under a very tight budget where only one optional section fits after core,
    // Guardrails must survive rather than being crowded out by Working or Profile.
    const coreOnlyBlock = buildPersonalContextBlock({
      input: {
        threadId: "t-priority-tight",
        projectSlug: "t3code",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "",
      profile: "",
      workingItems: [],
    });
    const tightBudget = Buffer.byteLength(coreOnlyBlock, "utf8") + 70;
    const tightBlock = buildPersonalContextBlock({
      input: {
        threadId: "t-priority-tight",
        projectSlug: "t3code",
        nowIso: "2026-11-26T10:00:00.000Z",
        maxBytes: tightBudget,
      },
      isOptOut: false,
      guardrails,
      profile: hugeProfile,
      workingItems: hugeWorking,
    });
    assert.isAtMost(Buffer.byteLength(tightBlock, "utf8"), tightBudget);
    assert.isTrue(tightBlock.startsWith("<personal_context>\n"));
    assert.isTrue(tightBlock.endsWith("\n</personal_context>"));
    assert.include(tightBlock, "[红线 Guardrails]");
    assert.notInclude(tightBlock, "[偏好 Profile]");
  });

  it("enforces runtime proactive Pause directives (all, scoped, date expiry) and strips expired lines", () => {
    const items: ReadonlyArray<WorkingItem> = [
      makeWorkingItem({
        id: "w-proj",
        priority: "medium",
        scope: "blueapron-project",
        summary: "跟进 BLUE-10420 收尾",
      }),
      makeWorkingItem({
        id: "w-global",
        priority: "medium",
        scope: "global",
        summary: "全局待跟进事项",
      }),
    ];

    const scopedGuardrails = [
      "# Guardrails",
      '- Pause: blueapron-project until 2026-12-01 (said 2026-11-27: "这周先别提醒 BA 票")',
      "- Pause: invalid-date until 2026-02-30",
    ].join("\n");

    const activeRules = parseProactivePauseRules(scopedGuardrails, "2026-11-28T10:00:00.000Z");
    assert.isFalse(activeRules.pauseAll);
    assert.isTrue(activeRules.pausedScopes.has("blueapron-project"));
    assert.isFalse(activeRules.pausedScopes.has("invalid-date"));

    const duringScopedPause = buildPersonalContextBlock({
      input: {
        threadId: "t-pause-scoped",
        projectSlug: "blueapron-project",
        nowIso: "2026-12-01T23:59:00.000Z",
      },
      isOptOut: false,
      guardrails: scopedGuardrails,
      profile: "- 简洁回答",
      workingItems: items,
    });
    assert.notInclude(duringScopedPause, "w-proj");
    assert.include(duringScopedPause, "w-global");
    assert.include(duringScopedPause, "Pause: blueapron-project until 2026-12-01");

    const afterScopedPause = buildPersonalContextBlock({
      input: {
        threadId: "t-pause-expired",
        projectSlug: "blueapron-project",
        nowIso: "2026-12-02T00:00:01.000Z",
      },
      isOptOut: false,
      guardrails: scopedGuardrails,
      profile: "- 简洁回答",
      workingItems: items,
    });
    assert.include(afterScopedPause, "w-proj");
    assert.include(afterScopedPause, "w-global");
    assert.notInclude(afterScopedPause, "Pause: blueapron-project until 2026-12-01");

    const pauseAllGuardrails = "- Pause: all until 2026-12-05";
    const duringPauseAll = buildPersonalContextBlock({
      input: {
        threadId: "t-pause-all",
        projectSlug: "blueapron-project",
        nowIso: "2026-12-01T12:00:00.000Z",
      },
      isOptOut: false,
      guardrails: pauseAllGuardrails,
      profile: "- 简洁回答",
      workingItems: items,
    });
    assert.notInclude(duringPauseAll, "[待跟进 Working]");
    assert.notInclude(duringPauseAll, "w-proj");
    assert.notInclude(duringPauseAll, "w-global");
  });

  it("ignores Pause directive examples inside backtick and tilde fenced code blocks", () => {
    const guardrails = [
      "# Guardrails",
      "- 示例说明：",
      "  ```txt",
      "  - Pause: all",
      "  - Pause: fenced-backtick until 2099-01-01",
      "  - Pause: expired-example until 2020-01-01",
      "  ```",
      "~~~md",
      "- Pause: fenced-tilde until 2099-01-01",
      "Pause: all",
      "~~~",
      "- ```txt",
      "  - Pause: first-line-fence until 2099-01-01",
      "  ```",
      "- Pause: real-scope until 2026-12-10",
    ].join("\n");

    const rules = parseProactivePauseRules(guardrails, "2026-12-05T12:00:00.000Z");
    assert.isFalse(rules.pauseAll);
    assert.isFalse(rules.pausedScopes.has("fenced-backtick"));
    assert.isFalse(rules.pausedScopes.has("fenced-tilde"));
    assert.isFalse(rules.pausedScopes.has("first-line-fence"));
    assert.isTrue(rules.pausedScopes.has("real-scope"));

    const block = buildPersonalContextBlock({
      input: {
        threadId: "t-fenced-pause",
        projectSlug: "fenced-backtick",
        nowIso: "2026-12-05T12:00:00.000Z",
      },
      isOptOut: false,
      guardrails,
      profile: "- 简洁回答",
      workingItems: [
        makeWorkingItem({
          id: "w-fenced",
          priority: "medium",
          scope: "fenced-backtick",
          summary: "不应被代码块中的 Pause 示例静音",
        }),
      ],
    });
    assert.include(block, "w-fenced");
    assert.include(block, "- Pause: expired-example until 2020-01-01");
  });

  it("builds a compact lessons index prioritizing latest entries in project scope then global without leaking other scopes", () => {
    const lessons = {
      t3code: [
        "# 项目经验：t3code",
        "- 最早旧经验：应排在更新的条目之后。",
        "- **桌面端 CORS**：仅放行 GET, POST, OPTIONS，自研前端接口应使用 POST 而非 PUT。",
        "- # pre-commit 全仓 `knip:check` 会扫描未跟踪文件，多余 export 会阻塞无关提交；提交前务必跑检查。",
      ].join("\n"),
      global: [
        "# Global Lessons",
        "- 排查 prod 数据前先确认 Docker 与 VPN 就绪；查询大表前先 EXPLAIN 确认走索引。",
      ].join("\n"),
      "other-project": "# Other\n- 不应泄露给 t3code 会话的私有经验",
    };

    const index = buildLessonsIndex(lessons, "t3code");
    const lines = index.split("\n");
    assert.strictEqual(lines.length, 4);
    assert.isTrue(lines[0]!.startsWith("- [t3code] pre-commit"));
    assert.isTrue(lines[1]!.startsWith("- [t3code] 桌面端 CORS"));
    assert.isTrue(lines[2]!.startsWith("- [t3code] 最早旧经验"));
    assert.isTrue(lines[3]!.startsWith("- [global] 排查 prod"));
    assert.notInclude(index, "other-project");
    assert.notInclude(index, "**");
    assert.notInclude(index, "- [t3code] #");

    const block = buildPersonalContextBlock({
      input: {
        threadId: "t-lessons-idx",
        projectSlug: "t3code",
        nowIso: "2026-11-27T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "- 禁止擅自 git push",
      profile: "# Profile\n## 当前重心\n- 先跑通真实 Ticket\n## 取舍原则\n- 交付优先于框架优雅",
      workingItems: [],
      lessons,
    });
    assert.include(block, "【当前重心】");
    assert.include(block, "【取舍原则】");
    assert.include(block, "[经验索引 Lessons]");
    assert.include(block, "[t3code] pre-commit");
    assert.include(block, "[t3code] 桌面端 CORS");
    assert.include(block, "[global] 排查 prod");
    assert.notInclude(block, "不应泄露给 t3code");
    assert.isAtMost(Buffer.byteLength(block, "utf8"), DEFAULT_PERSONAL_CONTEXT_MAX_BYTES);
  });

  it("excludes both timed remindAt items (future and due) and untimed high items from active working injection", () => {
    const items: ReadonlyArray<WorkingItem> = [
      makeWorkingItem({
        id: "w-future-high",
        priority: "high",
        remindAt: "2026-11-26T11:00:00.000Z",
        summary: "一小时后提醒我发版",
      }),
      makeWorkingItem({
        id: "w-due-medium",
        priority: "medium",
        remindAt: "2026-11-26T09:55:00.000Z",
        summary: "已到点的定时提醒",
      }),
      makeWorkingItem({
        id: "w-untimed-high",
        priority: "high",
        remindAt: null,
        summary: "无定时的高优提醒",
      }),
      makeWorkingItem({
        id: "w-normal-med",
        priority: "medium",
        remindAt: null,
        summary: "常规中优待跟进",
      }),
      makeWorkingItem({
        id: "w-normal-low",
        priority: "low",
        remindAt: null,
        summary: "普通待跟进",
      }),
    ];

    const selected = selectActiveWorkingItems(items, "t3code", "2026-11-26T10:00:00.000Z");
    assert.deepStrictEqual(
      selected.map((item) => item.id),
      ["w-normal-med", "w-normal-low"],
    );

    const block = buildPersonalContextBlock({
      input: {
        threadId: "t-remind",
        projectSlug: "t3code",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "- 禁止擅自 git push",
      profile: "- 直接给结论",
      workingItems: items,
    });
    assert.notInclude(block, "一小时后提醒我发版");
    assert.notInclude(block, "已到点的定时提醒");
    assert.notInclude(block, "无定时的高优提醒");
    assert.include(block, "常规中优待跟进");
    assert.include(block, "普通待跟进");
    assert.include(block, 'personal_memory_note(target="working", remindAt="<ISO>", ...)');
  });

  it("buildReadOnlyPreferencesBlock returns only Guardrails and Profile without protocol/working/lessons/XML and respects UTF-8 maxBytes", () => {
    assert.strictEqual(DEFAULT_READ_ONLY_PREFERENCES_MAX_BYTES, 3600);

    // Empty, comment-only, or expired-pause-only inputs return "".
    assert.strictEqual(
      buildReadOnlyPreferencesBlock({
        guardrails: "# Guardrails\n> quote\n<!-- comment -->\n- Pause: all until 2026-11-20",
        profile: "# Profile\n> note\n",
        nowIso: "2026-11-26T10:00:00.000Z",
      }),
      "",
    );

    const summary = buildReadOnlyPreferencesBlock({
      guardrails: [
        "# Guardrails",
        "- 严禁未经确认执行 git push",
        "- Pause: t3code until 2026-11-25 (expired)",
        "- Pause: t3code until 2026-12-05 (active)",
      ].join("\n"),
      profile: [
        "# Profile",
        "## 当前重心",
        "- 优先跑通真实工作流",
        "## 取舍原则",
        "- 最小入侵优先于大改架构",
      ].join("\n"),
      nowIso: "2026-11-26T10:00:00.000Z",
    });

    assert.include(summary, "[红线 Guardrails]");
    assert.include(summary, "严禁未经确认执行 git push");
    assert.notInclude(summary, "2026-11-25");
    assert.include(summary, "2026-12-05");
    assert.include(summary, "[偏好 Profile]");
    assert.include(summary, "【当前重心】");
    assert.include(summary, "【取舍原则】");
    assert.notInclude(summary, "<personal_context>");
    assert.notInclude(summary, "</personal_context>");
    assert.notInclude(summary, "[发言协议]");
    assert.notInclude(summary, "[个人记忆工具]");
    assert.notInclude(summary, "[待跟进 Working]");
    assert.notInclude(summary, "[经验索引 Lessons]");
    assert.isAtMost(Buffer.byteLength(summary, "utf8"), DEFAULT_READ_ONLY_PREFERENCES_MAX_BYTES);

    // Enforces UTF-8 byte cap with Guardrails priority (~45%) and remainder for Profile.
    const hugeGuardrails = Array.from(
      { length: 60 },
      (_, idx) => `- 红线规则 #${idx + 1}：绝不自动执行外部写操作或泄露凭据 🚫。`,
    ).join("\n");
    const hugeProfile = Array.from(
      { length: 60 },
      (_, idx) => `- 偏好规则 #${idx + 1}：中文叙述搭配英文专有名词 🚀。`,
    ).join("\n");

    const defaultCapped = buildReadOnlyPreferencesBlock({
      guardrails: hugeGuardrails,
      profile: hugeProfile,
      nowIso: "2026-11-26T10:00:00.000Z",
    });
    assert.isAtMost(
      Buffer.byteLength(defaultCapped, "utf8"),
      DEFAULT_READ_ONLY_PREFERENCES_MAX_BYTES,
    );
    assert.notInclude(defaultCapped, "\uFFFD");
    assert.include(defaultCapped, "[红线 Guardrails]");
    assert.include(defaultCapped, "[偏好 Profile]");
    const [guardrailsSection] = defaultCapped.split("\n\n[偏好 Profile]");
    assert.isAtMost(
      Buffer.byteLength(guardrailsSection ?? "", "utf8"),
      Math.floor(DEFAULT_READ_ONLY_PREFERENCES_MAX_BYTES * 0.45),
    );

    for (const budget of [600, 120, 40, 20, 0]) {
      const tight = buildReadOnlyPreferencesBlock({
        guardrails: hugeGuardrails,
        profile: hugeProfile,
        nowIso: "2026-11-26T10:00:00.000Z",
        maxBytes: budget,
      });
      assert.isAtMost(Buffer.byteLength(tight, "utf8"), budget, `expected <= ${budget} bytes`);
      assert.notInclude(tight, "\uFFFD");
    }
  });

  it("selectRelevantLessons matches by prompt relevance, returns 0 on unrelated prompts, ignores archived/other scopes, and prefers project scope + hits", () => {
    const lessons: ReadonlyArray<PersonalLesson> = [
      makeLesson({
        id: "l-proj-sqlite",
        scope: "t3code",
        title: "SQLite WAL 连接清理",
        body: "测试目录删除前必须关闭 SQLite WAL 连接，否则报 EBUSY。",
        keywords: ["sqlite", "wal", "vitest"],
        hitCount: 3,
      }),
      makeLesson({
        id: "l-global-sqlite",
        scope: "global",
        title: "SQLite 索引设计",
        body: "为高频查询字段建立联合索引以减少全表扫描。",
        keywords: ["sqlite", "index"],
        hitCount: 0,
      }),
      makeLesson({
        id: "l-archived-sqlite",
        scope: "t3code",
        title: "已归档的 SQLite 旧规则",
        body: "不再使用的 SQLite 规则。",
        keywords: ["sqlite"],
        status: "archived",
      }),
      makeLesson({
        id: "l-other-project",
        scope: "other-repo",
        title: "SQLite 其他项目经验",
        body: "不应该泄露给 t3code 会话。",
        keywords: ["sqlite"],
      }),
      makeLesson({
        id: "l-unrelated-css",
        scope: "t3code",
        title: "Tailwind CSS 主题色",
        body: "暗色模式使用 CSS 变量控制边框透明度。",
        keywords: ["tailwind", "css"],
      }),
    ];

    // Relevant prompt matches project + global SQLite lessons, ordered by project scope & hits
    const matched = selectRelevantLessons(
      lessons,
      "t3code",
      "帮我排查一下 SQLite WAL 锁文件导致测试失败的问题",
    );
    assert.deepStrictEqual(
      matched.map((l) => l.id),
      ["l-proj-sqlite", "l-global-sqlite"],
    );

    // Completely unrelated prompt returns 0 lessons (no blind tail injection!)
    const unrelated = selectRelevantLessons(
      lessons,
      "t3code",
      "请帮我写一段 Kafka consumer rebalance 的 Go 单测",
    );
    assert.deepStrictEqual(unrelated, []);

    // Empty prompt (background task) falls back to up to 3 top active lessons prioritizing project scope & hits
    const fallback = selectRelevantLessons(lessons, "t3code", "");
    assert.deepStrictEqual(
      fallback.map((l) => l.id),
      ["l-proj-sqlite", "l-unrelated-css", "l-global-sqlite"],
    );
  });

  it("reserves guaranteed lessons budget ahead of huge profile when lessons match, and omits Lessons section when 0 match", () => {
    const hugeProfile = Array.from(
      { length: 80 },
      (_, idx) =>
        `- 详细偏好条目 #${idx + 1}：保持严谨的工程回复风格并附带完整文件路径、分支信息与验证结果。`,
    ).join("\n");

    const matchedLesson = makeLesson({
      id: "l-budget-1",
      scope: "t3code",
      title: "Effect Layer 作用域约定",
      body: "Effect v4 中 Layer.effect 原生支持 Scope，不需要手动包裹 Layer.scoped。",
      keywords: ["effect", "layer", "scope"],
      hitCount: 5,
    });

    const withMatch = buildPersonalContextBlockDetailed({
      input: {
        threadId: "t-budget-match",
        projectSlug: "t3code",
        userPrompt: "Effect v4 里 Layer.effect 和 Scope 怎么配合？",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "- 禁止未确认执行 force push",
      profile: hugeProfile,
      workingItems: [],
      lessonItems: [matchedLesson],
    });

    assert.deepStrictEqual(withMatch.selectedLessonIds, ["l-budget-1"]);
    assert.include(withMatch.text, "[经验索引 Lessons]");
    assert.include(withMatch.text, "[l-budget-1] [t3code] Effect Layer 作用域约定");
    assert.include(withMatch.text, "Layer.effect 原生支持 Scope");
    assert.isAtMost(Buffer.byteLength(withMatch.text, "utf8"), DEFAULT_PERSONAL_CONTEXT_MAX_BYTES);

    const withoutMatch = buildPersonalContextBlockDetailed({
      input: {
        threadId: "t-budget-nomatch",
        projectSlug: "t3code",
        userPrompt: "帮我查一下 BigQuery 的 WBR 指标定义",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "- 禁止未确认执行 force push",
      profile: hugeProfile,
      workingItems: [],
      lessonItems: [matchedLesson],
    });

    assert.deepStrictEqual(withoutMatch.selectedLessonIds, []);
    assert.notInclude(withoutMatch.text, "[经验索引 Lessons]");
  });

  it("excludes lessons dropped by a tight maxBytes budget from selectedLessonIds", () => {
    const lessons: ReadonlyArray<PersonalLesson> = [
      makeLesson({
        id: "l-fit-1",
        scope: "t3code",
        title: "SQLite WAL 第一条",
        body: "测试退出前必须关闭 SQLite WAL 连接，防止 Windows 和 macOS 清理临时目录报 EBUSY。",
        keywords: ["sqlite", "wal"],
        hitCount: 5,
      }),
      makeLesson({
        id: "l-drop-2",
        scope: "t3code",
        title: "SQLite WAL 第二条超长补充经验",
        body: "这是一条非常长的补充经验，用来占满剩余字节预算并确保在紧缩 maxBytes 下不会被截断后仍计入命中次数。".repeat(
          4,
        ),
        keywords: ["sqlite", "wal"],
        hitCount: 1,
      }),
    ];

    const full = buildPersonalContextBlockDetailed({
      input: {
        threadId: "t-tight-full",
        projectSlug: "t3code",
        userPrompt: "排查 SQLite WAL 清理报错",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "- 禁止擅自 git push",
      profile: "- 保持简洁",
      workingItems: [],
      lessonItems: lessons,
    });
    assert.deepStrictEqual(full.selectedLessonIds, ["l-fit-1", "l-drop-2"]);

    // Compute a budget that fits the first lesson but cannot fit the second huge lesson.
    const oneLessonOnly = buildPersonalContextBlockDetailed({
      input: {
        threadId: "t-tight-one",
        projectSlug: "t3code",
        userPrompt: "排查 SQLite WAL 清理报错",
        nowIso: "2026-11-26T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: "- 禁止擅自 git push",
      profile: "- 保持简洁",
      workingItems: [],
      lessonItems: [lessons[0]!],
    });
    const tightBudget = Buffer.byteLength(oneLessonOnly.text, "utf8") + 20;

    const packed = buildPersonalContextBlockDetailed({
      input: {
        threadId: "t-tight-packed",
        projectSlug: "t3code",
        userPrompt: "排查 SQLite WAL 清理报错",
        nowIso: "2026-11-26T10:00:00.000Z",
        maxBytes: tightBudget,
      },
      isOptOut: false,
      guardrails: "- 禁止擅自 git push",
      profile: "- 保持简洁",
      workingItems: [],
      lessonItems: lessons,
    });
    assert.isAtMost(Buffer.byteLength(packed.text, "utf8"), tightBudget);
    assert.include(packed.text, "[l-fit-1]");
    assert.notInclude(packed.text, "[l-drop-2]");
    assert.deepStrictEqual(packed.selectedLessonIds, ["l-fit-1"]);
  });

  it("filters English stop-words, CJK fillers, single 2-char ASCII tokens, and avoids short prefix collisions like port vs portal", () => {
    const lessons: ReadonlyArray<PersonalLesson> = [
      makeLesson({
        id: "l-stopwords",
        scope: "t3code",
        title: "Use this with that for your",
        body: "We can get and set what they have from this in the",
        keywords: ["use", "get", "set", "this"],
      }),
      makeLesson({
        id: "l-cjk-filler",
        scope: "t3code",
        title: "我们可以处理这个问题的方式",
        body: "如果我们需要看一下那个问题，没有关系，还是可以这样处理。",
        keywords: ["可以", "需要", "问题", "处理"],
      }),
      makeLesson({
        id: "l-two-char",
        scope: "t3code",
        title: "PR review checklist",
        body: "Run typecheck before opening a PR.",
        keywords: ["pr"],
      }),
      makeLesson({
        id: "l-portal",
        scope: "t3code",
        title: "Customer portal SSO login",
        body: "Portal formatting rules apply to customer portal banners.",
        keywords: ["portal", "format"],
      }),
    ];

    // English stop-word-only prompt matches nothing
    assert.deepStrictEqual(
      selectRelevantLessons(lessons, "t3code", "how can we get and set this for your team"),
      [],
    );

    // CJK filler-only prompt matches nothing
    assert.deepStrictEqual(
      selectRelevantLessons(lessons, "t3code", "我们可以怎么处理这个问题，需要看一下方式"),
      [],
    );

    // Single 2-char ASCII token alone cannot exceed MIN_LESSON_PROMPT_MATCH_SCORE
    assert.deepStrictEqual(selectRelevantLessons(lessons, "t3code", "pr"), []);

    // Short 4-char tokens 'port' / 'form' must NOT false-match 'portal' / 'format'
    assert.deepStrictEqual(
      selectRelevantLessons(lessons, "t3code", "check server port and form validation"),
      [],
    );

    // Exact match on 'portal' still matches cleanly
    assert.deepStrictEqual(
      selectRelevantLessons(lessons, "t3code", "debug customer portal SSO").map((l) => l.id),
      ["l-portal"],
    );
  });

  it("compacts built-in default guardrails on injection to prevent truncating custom rules while preserving modified built-ins verbatim", () => {
    const withCustom = [
      DEFAULT_GUARDRAILS_TEMPLATE.trimEnd(),
      "- 自定义安全红线 A：未经授权禁止写入生产配置。",
      "- 自定义安全红线 B：所有本地脚本默认 dry-run 预览后再执行。",
      "- Pause: blueapron until 2026-12-20",
    ].join("\n");

    const block = buildPersonalContextBlock({
      input: {
        threadId: "t-guardrail-compact",
        projectSlug: "t3code",
        nowIso: "2026-12-01T10:00:00.000Z",
      },
      isOptOut: false,
      guardrails: withCustom,
      profile: "## 当前重心\n- 推进 Personal Agent 改造。\n## 习惯与协作\n- 直给简短。",
      workingItems: [],
    });

    assert.include(block, "1. 后台任务仅限本地可逆准备");
    assert.include(block, "6. 不可逆操作超时或报错禁止盲目重试");
    assert.include(block, "自定义安全红线 A：未经授权禁止写入生产配置。");
    assert.include(block, "自定义安全红线 B：所有本地脚本默认 dry-run 预览后再执行。");
    assert.include(block, "Pause: blueapron until 2026-12-20");
    assert.include(block, "直给简短。");
    assert.isAtMost(Buffer.byteLength(block, "utf8"), DEFAULT_PERSONAL_CONTEXT_MAX_BYTES);

    // User-edited built-in clause falls back verbatim without dropping custom wording
    const editedBuiltin = DEFAULT_GUARDRAILS_TEMPLATE.replace(
      "严禁一切对外可见操作",
      "绝对禁止任何未审批的对外可见操作与外部 webhook 调用",
    );
    const editedBlock = buildReadOnlyPreferencesBlock({
      guardrails: editedBuiltin,
      profile: "- 保持精简",
      nowIso: "2026-12-01T10:00:00.000Z",
    });
    assert.include(editedBlock, "绝对禁止任何未审批的对外可见操作与外部 webhook 调用");
  });
});
