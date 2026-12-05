import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { PersonalOverviewMemory } from "./personalApiClient";
import { PersonalCognitionView, type CognitionViewMode } from "./PersonalCognitionView";

function makeMemory(overrides: Partial<PersonalOverviewMemory> = {}): PersonalOverviewMemory {
  return {
    profile: [
      "# 个人画像与偏好 (Profile)",
      "",
      "> 长期沟通习惯与当前主线目标。",
      "",
      "## 当前重心",
      "",
      "- **主线项目**：完善 `PersonalCognitionView` 的 **阅读体验**。",
      "- **代码质量**：每次改动前先跑 `typecheck`。",
      "",
      "## 沟通偏好",
      "",
      "- 结论先行，不铺垫客套话。",
    ].join("\n"),
    guardrails: [
      "# 个人红线 (Guardrails)",
      "",
      "> 所有任务都必须遵守的硬性边界。",
      "",
      "## 默认红线",
      "",
      "1. **对外确认**：严禁未确认执行 `git push`。",
      "2. **凭据隔离**：绝不把 Token 写入记忆文件。",
      "- Never auto-close production alerts.",
      "- Pause: ct-studio until 2026-12-20 (deep focus week)",
      "- Pause: legacy-app until 2026-11-01",
    ].join("\n"),
    lessons: [
      {
        scope: "global",
        content: [
          "# 全局经验",
          "",
          "> 跨项目通用经验。",
          "",
          "- **Redis latency** [2026-11-28]: Always check `maxclients` and pool exhaustion first.",
          "- **PR review** [2026-11-30]: Include exact verification commands.",
        ].join("\n"),
      },
      {
        scope: "ct-studio",
        content: [
          "# 项目经验：ct-studio",
          "",
          "- **BigQuery query** [2026-12-01]: Use `query-dw` for historical analytics.",
          "- **Redis local reset** [2026-12-02]: Flush local Redis before replaying scenarios.",
        ].join("\n"),
      },
    ],
    lastIncrementalAt: "2026-12-05T06:00:00.000Z",
    lastDailyCompactAt: null,
    optOutThreadCount: 3,
    ...overrides,
  };
}

const FIXED_NOW = new Date(2026, 11, 5, 12, 0, 0);

describe("PersonalCognitionView", () => {
  it("renders readable structured markdown without raw heading or bold syntax, plus pause banner and metadata", async () => {
    const onAddFeedback = vi.fn();
    await using screen = await render(
      <PersonalCognitionView
        memory={makeMemory()}
        timestampFormat="24-hour"
        onAddFeedback={onAddFeedback}
        now={FIXED_NOW}
      />,
    );

    const readerView = screen.container.querySelector('[data-slot="cognition-reader-view"]');
    expect(readerView).not.toBeNull();
    const visibleText = readerView?.textContent ?? "";

    // No raw markdown syntax noise in reader view
    expect(visibleText).not.toContain("## 当前重心");
    expect(visibleText).not.toContain("**主线项目**");
    expect(visibleText).not.toContain("**对外确认**");

    // Structured sections, inline code, and strong elements render cleanly
    await expect.element(screen.getByText("当前重心")).toBeVisible();
    await expect.element(screen.getByText("主线项目")).toBeVisible();
    await expect.element(screen.getByText("阅读体验")).toBeVisible();
    expect(readerView?.querySelectorAll("code").length).toBeGreaterThan(0);

    // Pause banner highlights active and expired pause rules
    const pauseBanner = screen.container.querySelector('[data-slot="cognition-pause-banner"]');
    expect(pauseBanner).not.toBeNull();
    expect(pauseBanner?.textContent).toContain("ct-studio");
    expect(pauseBanner?.textContent).toContain("2026-12-20");
    expect(pauseBanner?.textContent).toContain("Active");
    expect(pauseBanner?.textContent).toContain("legacy-app");
    expect(pauseBanner?.textContent).toContain("Expired");

    // Metadata bar displays opt-out count, scope count, and "Never" for missing daily compact
    expect(screen.container.textContent).toContain("3");
    expect(screen.container.textContent).toContain("Never");
  });

  it("switches lesson scopes and passes the currently active scope when clicking Add lesson", async () => {
    const onAddFeedback = vi.fn();
    await using screen = await render(
      <PersonalCognitionView
        memory={makeMemory()}
        timestampFormat="24-hour"
        onAddFeedback={onAddFeedback}
        now={FIXED_NOW}
      />,
    );

    // Defaults to global scope
    await expect.element(screen.getByText("Redis latency")).toBeVisible();
    await expect.element(screen.getByText("2026-11-28")).toBeVisible();

    await screen.getByRole("button", { name: "Add lesson" }).click();
    expect(onAddFeedback).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: "lesson", scope: "global" }),
    );

    // Switch to ct-studio scope
    await screen.getByRole("tab", { name: /ct-studio/ }).click();
    await expect.element(screen.getByText("BigQuery query")).toBeVisible();
    await expect.element(screen.getByText("2026-12-01")).toBeVisible();

    await screen.getByRole("button", { name: "Add lesson" }).click();
    expect(onAddFeedback).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: "lesson", scope: "ct-studio" }),
    );
  });

  it("filters across profile, guardrails, and lessons with per-scope match counts and empty state recovery", async () => {
    await using screen = await render(
      <PersonalCognitionView
        memory={makeMemory()}
        timestampFormat="24-hour"
        onAddFeedback={vi.fn()}
        now={FIXED_NOW}
      />,
    );

    const searchInput = screen.getByRole("searchbox", { name: "Search cognition" });
    await searchInput.fill("BigQuery");

    // Scope pills show 0/2 for global and 1/2 for ct-studio
    await expect.element(screen.getByRole("tab", { name: /global.*0\/2/ })).toBeVisible();
    await expect.element(screen.getByRole("tab", { name: /ct-studio.*1\/2/ })).toBeVisible();

    // Non-matching Profile card is hidden during search
    expect(screen.container.querySelector('[data-slot="cognition-profile-card"]')).toBeNull();

    // Search with zero matches shows empty state and Clear search button
    await searchInput.fill("totally-unmatched-needle");
    await expect.element(screen.getByText("No matching cognition entries")).toBeVisible();

    await screen.getByRole("button", { name: "Clear search" }).first().click();
    await expect.element(screen.getByText("当前重心")).toBeVisible();
  });

  it("toggles between Reader and raw Markdown views while preserving scope switching", async () => {
    await using screen = await render(
      <PersonalCognitionView
        memory={makeMemory()}
        timestampFormat="24-hour"
        onAddFeedback={vi.fn()}
        now={FIXED_NOW}
      />,
    );

    await screen.getByRole("button", { name: "Markdown" }).click();

    const rawView = screen.container.querySelector('[data-slot="cognition-raw-view"]');
    expect(rawView).not.toBeNull();
    expect(rawView?.textContent).toContain("## 当前重心");
    expect(rawView?.textContent).toContain("**Redis latency**");

    // Scope switching works in Markdown view too
    await screen.getByRole("tab", { name: /ct-studio/ }).click();
    expect(rawView?.textContent).toContain("**BigQuery query**");

    // Toggle back to Reader view
    await screen.getByRole("button", { name: "Reader" }).click();
    expect(screen.container.querySelector('[data-slot="cognition-reader-view"]')).not.toBeNull();
    await expect.element(screen.getByText("BigQuery query")).toBeVisible();
  });

  it("hides search input and match counts in Markdown mode while preserving Reader query when switching back", async () => {
    await using screen = await render(
      <PersonalCognitionView
        memory={makeMemory()}
        timestampFormat="24-hour"
        onAddFeedback={vi.fn()}
        now={FIXED_NOW}
      />,
    );

    const searchInput = screen.getByRole("searchbox", { name: "Search cognition" });
    await searchInput.fill("BigQuery");
    await expect.element(screen.getByRole("tab", { name: /ct-studio.*1\/2/ })).toBeVisible();

    // Switch to raw Markdown mode: searchbox hidden, match/total counts omitted, paused filter hint visible
    await screen.getByRole("button", { name: "Markdown" }).click();
    expect(screen.container.querySelector('input[type="search"]')).toBeNull();
    const rawView = screen.container.querySelector('[data-slot="cognition-raw-view"]');
    expect(rawView?.textContent).not.toContain("1/2");
    expect(rawView?.textContent).not.toContain("0/2");
    expect(screen.container.textContent).toContain('"BigQuery"');

    // Switch back to Reader: previous query is restored and still filtering
    await screen.getByRole("button", { name: "Reader" }).click();
    await expect
      .element(screen.getByRole("searchbox", { name: "Search cognition" }))
      .toHaveValue("BigQuery");
    await expect.element(screen.getByRole("tab", { name: /ct-studio.*1\/2/ })).toBeVisible();
  });

  it("renders markdown links with colons, resolves reference-style links, and renders external images without <img> tags", async () => {
    const memory = makeMemory({
      profile: [
        "# Profile",
        "",
        "## Links & Media",
        "",
        "- [Runbook: build](https://example.com/build)",
        "- [说明：构建](https://example.com/zh-build)",
        "- [Architecture doc: v2][arch-doc]",
        "- ![System diagram](https://example.com/diagram.png)",
        "- ![Unsafe image](javascript:alert(1))",
        "",
        "[arch-doc]: https://example.com/arch-v2",
      ].join("\n"),
      guardrails:
        "# Guardrails\n\n- Check [Policy: deploy][pol]\n\n[pol]: https://example.com/policy",
    });

    await using screen = await render(
      <PersonalCognitionView
        memory={memory}
        timestampFormat="24-hour"
        onAddFeedback={vi.fn()}
        now={FIXED_NOW}
      />,
    );

    const readerView = screen.container.querySelector('[data-slot="cognition-reader-view"]');
    expect(readerView).not.toBeNull();

    // No <img> elements rendered anywhere (prevents automatic remote image requests)
    expect(readerView?.querySelectorAll("img").length).toBe(0);

    // Inline links with ASCII and Chinese colons render intact
    const buildLink = screen.getByRole("link", { name: "Runbook: build" });
    await expect.element(buildLink).toHaveAttribute("href", "https://example.com/build");

    const zhLink = screen.getByRole("link", { name: "说明：构建" });
    await expect.element(zhLink).toHaveAttribute("href", "https://example.com/zh-build");

    // Reference-style links resolve via extracted document link definitions
    const refLink = screen.getByRole("link", { name: "Architecture doc: v2" });
    await expect.element(refLink).toHaveAttribute("href", "https://example.com/arch-v2");

    const policyLink = screen.getByRole("link", { name: "Policy: deploy" });
    await expect.element(policyLink).toHaveAttribute("href", "https://example.com/policy");

    // Raw link reference definition lines are omitted from visible Reader text
    expect(readerView?.textContent).not.toContain("[arch-doc]:");
    expect(readerView?.textContent).not.toContain("[pol]:");

    // External image renders as safe clickable link chip with alt text
    const imageLink = screen.getByRole("link", { name: "System diagram" });
    await expect.element(imageLink).toHaveAttribute("href", "https://example.com/diagram.png");
    await expect.element(imageLink).toHaveAttribute("target", "_blank");

    // Unsafe image protocol renders non-clickable text chip, never an <a> or <img>
    await expect.element(screen.getByText("Unsafe image")).toBeVisible();
    expect(readerView?.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it("matches document descriptions when searching in Reader mode", async () => {
    await using screen = await render(
      <PersonalCognitionView
        memory={makeMemory()}
        timestampFormat="24-hour"
        onAddFeedback={vi.fn()}
        now={FIXED_NOW}
      />,
    );

    const searchInput = screen.getByRole("searchbox", { name: "Search cognition" });
    await searchInput.fill("长期沟通习惯");

    expect(screen.container.querySelector('[data-slot="cognition-profile-card"]')).not.toBeNull();
    await expect.element(screen.getByText("长期沟通习惯与当前主线目标。")).toBeVisible();
    await expect.element(screen.getByText("当前重心")).toBeVisible();
  });

  it("renders dedicated unavailable state with Retry action when memory is null and not loading", async () => {
    const onRetry = vi.fn();
    await using screen = await render(
      <PersonalCognitionView
        memory={null}
        loading={false}
        onRetry={onRetry}
        timestampFormat="24-hour"
        onAddFeedback={vi.fn()}
        now={FIXED_NOW}
      />,
    );

    expect(screen.container.querySelector('[data-slot="cognition-unavailable"]')).not.toBeNull();
    await expect.element(screen.getByText("Cognition snapshot unavailable")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Never");
    expect(screen.container.textContent).not.toContain("Private threads:");

    await screen.getByRole("button", { name: "Retry" }).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("preserves searchQuery, viewMode, and selectedScope across tab unmount/remount when controlled", async () => {
    function ControlledHarness() {
      const [tab, setTab] = useState<"other" | "cognition">("cognition");
      const [searchQuery, setSearchQuery] = useState("");
      const [viewMode, setViewMode] = useState<CognitionViewMode>("reader");
      const [selectedScope, setSelectedScope] = useState("global");

      return (
        <div>
          <button type="button" onClick={() => setTab("other")}>
            Switch Away
          </button>
          <button type="button" onClick={() => setTab("cognition")}>
            Switch Back
          </button>
          {tab === "cognition" ? (
            <PersonalCognitionView
              memory={makeMemory()}
              timestampFormat="24-hour"
              onAddFeedback={vi.fn()}
              searchQuery={searchQuery}
              onSearchQueryChange={setSearchQuery}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              selectedScope={selectedScope}
              onSelectedScopeChange={setSelectedScope}
              now={FIXED_NOW}
            />
          ) : (
            <div>Other tab</div>
          )}
        </div>
      );
    }

    await using screen = await render(<ControlledHarness />);

    await screen.getByRole("searchbox", { name: "Search cognition" }).fill("Redis");
    await screen.getByRole("tab", { name: /ct-studio/ }).click();
    await screen.getByRole("button", { name: "Markdown" }).click();

    await screen.getByRole("button", { name: "Switch Away" }).click();
    await expect.element(screen.getByText("Other tab")).toBeVisible();

    await screen.getByRole("button", { name: "Switch Back" }).click();
    expect(screen.container.querySelector('[data-slot="cognition-raw-view"]')).not.toBeNull();
    expect(screen.container.textContent).toContain("**BigQuery query**");
    expect(screen.container.textContent).toContain('"Redis"');

    await screen.getByRole("button", { name: "Reader" }).click();
    await expect
      .element(screen.getByRole("searchbox", { name: "Search cognition" }))
      .toHaveValue("Redis");
    await expect.element(screen.getByText("Redis local reset")).toBeVisible();
  });

  it("renders structured lessonItems with active/archived toggle, hit badges, keyword chips, inline edit, archive/restore, and 2-step delete", async () => {
    const onUpdateLesson = vi.fn().mockResolvedValue(undefined);
    const onDeleteLesson = vi.fn().mockResolvedValue(undefined);

    const memory = makeMemory({
      lessonItems: [
        {
          id: "l-global-1",
          scope: "global",
          title: "SQLite WAL cleanup",
          body: "Always close SQLite handles before deleting temp folders.",
          keywords: ["sqlite", "wal"],
          source: "user",
          status: "active",
          hitCount: 3,
          lastHitAt: "2026-12-04T12:00:00.000Z",
          sourceThreadIds: [],
          createdAt: "2026-11-28T10:00:00.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
        {
          id: "l-global-arch",
          scope: "global",
          title: "Archived old rule",
          body: "No longer relevant rule.",
          keywords: ["legacy"],
          source: "reflection",
          status: "archived",
          hitCount: 0,
          lastHitAt: null,
          sourceThreadIds: [],
          createdAt: "2026-09-01T10:00:00.000Z",
          updatedAt: "2026-09-02T10:00:00.000Z",
        },
        {
          id: "l-ct-1",
          scope: "ct-studio",
          title: "BigQuery WBR",
          body: "Prefer query-dw for analytics.",
          keywords: ["bigquery"],
          source: "agent",
          status: "active",
          hitCount: 0,
          lastHitAt: null,
          sourceThreadIds: [],
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z",
        },
      ],
    });

    await using screen = await render(
      <PersonalCognitionView
        memory={memory}
        timestampFormat="24-hour"
        onAddFeedback={vi.fn()}
        onUpdateLesson={onUpdateLesson}
        onDeleteLesson={onDeleteLesson}
        now={FIXED_NOW}
      />,
    );

    // Structured active lesson renders title, body, hit count, and keyword chips
    await expect.element(screen.getByText("SQLite WAL cleanup")).toBeVisible();
    await expect.element(screen.getByText("sqlite")).toBeVisible();
    await expect.element(screen.getByText("wal")).toBeVisible();
    expect(screen.container.textContent).toContain("3 hits");
    expect(screen.container.textContent).not.toContain("Archived old rule");

    // Inline Edit saves updated fields via onUpdateLesson
    await screen.getByRole("button", { name: "Edit" }).click();
    await screen.getByLabelText("Lesson title").fill("SQLite WAL cleanup v2");
    await screen.getByLabelText("Lesson keywords").fill("sqlite, wal, vitest");
    await screen.getByRole("button", { name: "Save" }).click();
    expect(onUpdateLesson).toHaveBeenCalledWith("l-global-1", {
      title: "SQLite WAL cleanup v2",
      body: "Always close SQLite handles before deleting temp folders.",
      scope: "global",
      keywords: ["sqlite", "wal", "vitest"],
    });

    // Archive button triggers status update
    await screen.getByRole("button", { name: "Archive" }).click();
    expect(onUpdateLesson).toHaveBeenCalledWith("l-global-1", { status: "archived" });

    // Switch status toggle to Archived and restore + 2-step delete
    await screen.getByRole("button", { name: /Archived.*1/ }).click();
    await expect.element(screen.getByText("Archived old rule")).toBeVisible();
    await expect.element(screen.getByText("legacy")).toBeVisible();

    await screen.getByRole("button", { name: "Restore" }).click();
    expect(onUpdateLesson).toHaveBeenCalledWith("l-global-arch", { status: "active" });

    await screen.getByRole("button", { name: "Delete" }).click();
    expect(onDeleteLesson).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Confirm delete" }).click();
    expect(onDeleteLesson).toHaveBeenCalledWith("l-global-arch");
  });

  it("shows raw lesson scope count and falls back to an available raw scope when switching to Markdown from an archived-only scope", async () => {
    const memory = makeMemory({
      lessons: [
        {
          scope: "global",
          content: "# Global\n\n- **Active global rule**: Always check raw view.\n",
        },
      ],
      lessonItems: [
        {
          id: "l-global-active",
          scope: "global",
          title: "Active global rule",
          body: "Always check raw view.",
          keywords: ["global"],
          source: "user",
          status: "active",
          hitCount: 0,
          lastHitAt: null,
          sourceThreadIds: [],
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
        {
          id: "l-arch-only",
          scope: "archived-repo",
          title: "Only archived rule",
          body: "No active mirror file exists for this scope.",
          keywords: ["old"],
          source: "reflection",
          status: "archived",
          hitCount: 0,
          lastHitAt: null,
          sourceThreadIds: [],
          createdAt: "2026-10-01T10:00:00.000Z",
          updatedAt: "2026-10-01T10:00:00.000Z",
        },
      ],
    });

    await using screen = await render(
      <PersonalCognitionView
        memory={memory}
        timestampFormat="24-hour"
        onAddFeedback={vi.fn()}
        now={FIXED_NOW}
      />,
    );

    // Select the archived-only scope in Reader view
    await screen.getByRole("tab", { name: /archived-repo/ }).click();

    // Switch to Raw Markdown view: badge count reflects raw scopes (1), and content falls back to global raw markdown
    await screen.getByRole("button", { name: "Markdown" }).click();
    const rawView = screen.container.querySelector('[data-slot="cognition-raw-view"]');
    expect(rawView).not.toBeNull();
    expect(rawView?.textContent).toContain("Active global rule");
    expect(rawView?.textContent).toContain("Lessons by scope1");
    expect(rawView?.textContent).not.toContain("archived-repo");
  });

  it("handles rejected onUpdateLesson and onDeleteLesson promises cleanly while preserving edit draft state", async () => {
    const onUpdateLesson = vi.fn().mockRejectedValue(new Error("Network failure"));
    let rejectDelete: ((reason?: unknown) => void) | undefined;
    const onDeleteLesson = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        }),
    );
    const unhandledRejections: Array<unknown> = [];
    const onUnhandled = (event: PromiseRejectionEvent) => {
      unhandledRejections.push(event.reason);
    };
    window.addEventListener("unhandledrejection", onUnhandled);

    try {
      const memory = makeMemory({
        lessonItems: [
          {
            id: "l-err-1",
            scope: "global",
            title: "Original title",
            body: "Original body",
            keywords: ["orig"],
            source: "user",
            status: "active",
            hitCount: 0,
            lastHitAt: null,
            sourceThreadIds: [],
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-01T10:00:00.000Z",
          },
        ],
      });

      await using screen = await render(
        <PersonalCognitionView
          memory={memory}
          timestampFormat="24-hour"
          onAddFeedback={vi.fn()}
          onUpdateLesson={onUpdateLesson}
          onDeleteLesson={onDeleteLesson}
          now={FIXED_NOW}
        />,
      );

      await screen.getByRole("button", { name: "Edit" }).click();
      await screen.getByLabelText("Lesson title").fill("Draft title kept on error");
      await screen.getByRole("button", { name: "Save" }).click();

      // Draft input stays open with user's edits after failed save
      await expect
        .element(screen.getByLabelText("Lesson title"))
        .toHaveValue("Draft title kept on error");

      // Cancel edit and verify rejected Archive & Delete do not throw unhandled rejections
      await screen.getByRole("button", { name: "Cancel" }).click();
      await screen.getByRole("button", { name: "Archive" }).click();
      await vi.waitFor(() => {
        expect(onUpdateLesson).toHaveBeenCalledTimes(2);
      });
      await expect.element(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
      await screen.getByRole("button", { name: "Delete" }).click();
      await screen.getByRole("button", { name: "Confirm delete" }).click();

      await expect.element(screen.getByRole("button", { name: /Confirm delete/ })).toBeDisabled();
      rejectDelete?.(new Error("Delete failed"));
      await expect.element(screen.getByRole("button", { name: "Confirm delete" })).toBeEnabled();

      expect(onDeleteLesson).toHaveBeenCalledTimes(1);
      expect(unhandledRejections).toHaveLength(0);
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
    }
  });

  it("renders the 7d recall effectiveness bar, expands recent recalls, and jumps to the matching scope and lesson on chip click", async () => {
    const memory = makeMemory({
      lessonItems: [
        {
          id: "l-global-1",
          scope: "global",
          title: "Global concise style",
          body: "Prefer concise Chinese summaries.",
          keywords: ["concise"],
          source: "user",
          status: "active",
          hitCount: 1,
          lastHitAt: "2026-12-04T09:00:00.000Z",
          sourceThreadIds: [],
          createdAt: "2026-11-28T10:00:00.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
        {
          id: "l-ct-1",
          scope: "ct-studio",
          title: "BigQuery WBR query",
          body: "Use query-dw for WBR analytics.",
          keywords: ["bigquery", "wbr"],
          source: "agent",
          status: "active",
          hitCount: 4,
          lastHitAt: "2026-12-05T08:00:00.000Z",
          sourceThreadIds: [],
          createdAt: "2026-11-28T10:00:00.000Z",
          updatedAt: "2026-12-02T10:00:00.000Z",
        },
        {
          id: "l-ct-zero",
          scope: "ct-studio",
          title: "Unused rule",
          body: "Zero hits so far.",
          keywords: ["unused"],
          source: "reflection",
          status: "active",
          hitCount: 0,
          lastHitAt: null,
          sourceThreadIds: [],
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
      ],
    });

    const lessonStats = {
      windowDays: 7,
      totalTurns: 20,
      matchedTurns: 9,
      hitRate: 0.45,
      totalMatches: 12,
      activeLessons: 3,
      archivedLessons: 1,
      zeroHitActiveLessons: 1,
      topLessons: [
        {
          id: "l-ct-1",
          scope: "ct-studio",
          title: "BigQuery WBR query",
          hitCount: 4,
          windowHits: 3,
          status: "active" as const,
        },
      ],
      recentRecalls: [
        {
          id: 101,
          threadId: "t-wbr",
          scope: "ct-studio",
          promptSnippet: "Check BigQuery WBR metrics for last week",
          matchedLessonIds: ["l-ct-1", "l-deleted-99"],
          matchedCount: 2,
          activeCandidateCount: 3,
          createdAt: "2026-12-05T08:00:00.000Z",
        },
      ],
    };

    const scrollIntoViewSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => {});

    try {
      await using screen = await render(
        <PersonalCognitionView
          memory={memory}
          lessonStats={lessonStats}
          timestampFormat="24-hour"
          onAddFeedback={vi.fn()}
          now={FIXED_NOW}
        />,
      );

      // Effectiveness strip renders 7d hit rate, active/archived, zero-hit badge, and collapsed toggle
      const bar = screen.container.querySelector('[data-slot="cognition-lesson-effectiveness"]');
      expect(bar).not.toBeNull();
      expect(bar?.textContent).toContain("7d recall: 45% (9/20 turns)");
      expect(bar?.textContent).toContain("3 active · 1 archived");
      expect(bar?.textContent).toContain("1 zero-hit");
      expect(screen.container.querySelector('[data-slot="cognition-recent-recalls"]')).toBeNull();

      // Expand Recent Recalls drawer
      await screen.getByRole("button", { name: /Recent recalls \(1\)/ }).click();
      const drawer = screen.container.querySelector('[data-slot="cognition-recent-recalls"]');
      expect(drawer).not.toBeNull();
      await expect
        .element(screen.getByText("Check BigQuery WBR metrics for last week"))
        .toBeVisible();
      expect(
        screen.container.querySelector('[data-slot="cognition-top-recalled"]')?.textContent,
      ).toContain("×3");

      // Deleted lesson in recentRecalls renders as a non-interactive muted badge (not a button)
      const deletedBadge = screen.container.querySelector(
        '[data-slot="cognition-recall-lesson-deleted"][data-lesson-id="l-deleted-99"]',
      );
      expect(deletedBadge).not.toBeNull();
      expect(deletedBadge?.tagName).not.toBe("BUTTON");
      expect(
        screen.container.querySelector(
          'button[data-slot="cognition-recall-lesson-chip"][data-lesson-id="l-deleted-99"]',
        ),
      ).toBeNull();

      // Click matched lesson chip -> jumps from "global" to "ct-studio" scope, focuses l-ct-1 card, and scrolls
      const recallChip = screen.container.querySelector<HTMLButtonElement>(
        '[data-slot="cognition-recall-lesson-chip"][data-lesson-id="l-ct-1"]',
      );
      expect(recallChip).not.toBeNull();
      recallChip?.click();

      await expect
        .element(screen.getByRole("tab", { name: /ct-studio/ }))
        .toHaveAttribute("aria-selected", "true");
      await vi.waitFor(() => {
        const focusedCard = screen.container.querySelector(
          '[data-slot="structured-lesson-card"][data-lesson-id="l-ct-1"]',
        );
        expect(focusedCard?.getAttribute("data-focused")).toBe("true");
        expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
      });

      // Re-clicking the already-focused lesson chip increments focus seq and re-triggers scrollIntoView
      recallChip?.click();
      await vi.waitFor(() => {
        expect(scrollIntoViewSpy).toHaveBeenCalledTimes(2);
      });

      // Manually changing scope clears the focused highlight
      await screen.getByRole("tab", { name: /global/ }).click();
      await screen.getByRole("tab", { name: /ct-studio/ }).click();
      const cardAfterScopeSwitch = screen.container.querySelector(
        '[data-slot="structured-lesson-card"][data-lesson-id="l-ct-1"]',
      );
      expect(cardAfterScopeSwitch?.getAttribute("data-focused")).toBeNull();
    } finally {
      scrollIntoViewSpy.mockRestore();
    }
  });
});
