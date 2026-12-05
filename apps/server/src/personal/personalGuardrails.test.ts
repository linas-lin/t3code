import { assert, describe, it } from "@effect/vitest";

import {
  BUILTIN_GUARDRAIL_RULES,
  DEFAULT_GUARDRAILS_TEMPLATE,
  composeGuardrailsMarkdown,
  parseProactivePauseRules,
  pruneExpiredPauseLines,
  renderGuardrailsForInjection,
  splitGuardrailsMarkdown,
} from "./personalGuardrails.ts";

describe("personalGuardrails", () => {
  it("splits default template into locked protectedPrefix and empty customSection", () => {
    const split = splitGuardrailsMarkdown(DEFAULT_GUARDRAILS_TEMPLATE);
    assert.isTrue(split.hasDefaultSection);
    assert.strictEqual(split.protectedPrefix, DEFAULT_GUARDRAILS_TEMPLATE);
    assert.strictEqual(split.customSection, "");
    assert.deepStrictEqual(split.customBullets, []);
    assert.isFalse(split.hasCustomRules);
  });

  it("extracts custom bullets, ## 自定义规则 headings, and Pause directives separately from built-in 1..6 rules", () => {
    const markdown = [
      DEFAULT_GUARDRAILS_TEMPLATE.trimEnd(),
      "",
      "## 自定义规则",
      "",
      "- 严禁修改 prod 数据库配置",
      "- Pause: ct-studio until 2026-12-20",
      "",
    ].join("\n");

    const split = splitGuardrailsMarkdown(markdown);
    assert.isTrue(split.hasDefaultSection);
    assert.strictEqual(split.protectedPrefix, DEFAULT_GUARDRAILS_TEMPLATE);
    assert.strictEqual(
      split.customSection,
      "## 自定义规则\n\n- 严禁修改 prod 数据库配置\n- Pause: ct-studio until 2026-12-20",
    );
    assert.deepStrictEqual(split.customBullets, [
      "严禁修改 prod 数据库配置",
      "Pause: ct-studio until 2026-12-20",
    ]);
    assert.isTrue(split.hasCustomRules);
  });

  it("falls back safely without losing content when ## 默认红线 heading is missing", () => {
    const handwritten = "# My Custom Guardrails\n\n- Never run rm -rf /\n- Pause: all\n";
    const split = splitGuardrailsMarkdown(handwritten);
    assert.isFalse(split.hasDefaultSection);
    assert.strictEqual(split.protectedPrefix, handwritten);
    assert.strictEqual(split.customSection, "");
    assert.isFalse(split.hasCustomRules);
  });

  it("treats empty ## 自定义规则 section as having no substantive custom rules", () => {
    const markdown = `${DEFAULT_GUARDRAILS_TEMPLATE.trimEnd()}\n\n## 自定义规则\n\n`;
    const split = splitGuardrailsMarkdown(markdown);
    assert.isTrue(split.hasDefaultSection);
    assert.isFalse(split.hasCustomRules);
    assert.deepStrictEqual(split.customBullets, []);
  });

  it("hard-locks protectedPrefix, normalizes custom bullets, and preserves unexpired Pause directives when omitted", () => {
    const previousCustom = [
      "## 自定义规则",
      "- 覆盖旧偏好：使用 pnpm",
      "- Pause: ct-studio until 2026-12-20",
      "- Pause: expired-repo until 2026-12-01",
      "- Pause: all",
    ].join("\n");

    const llmOutput = [
      "## 自定义规则",
      "",
      "## 自定义规则",
      "* 仅允许本地可逆操作",
      "禁止泄露测试账号",
      "",
    ].join("\n");

    const composed = composeGuardrailsMarkdown(DEFAULT_GUARDRAILS_TEMPLATE, llmOutput, {
      previousCustomSection: previousCustom,
      nowIso: "2026-12-10T10:00:00.000Z",
    });

    assert.isTrue(composed.startsWith(DEFAULT_GUARDRAILS_TEMPLATE.trimEnd()));
    assert.strictEqual(composed.match(/## 自定义规则/g)?.length, 1);
    assert.include(composed, "- 仅允许本地可逆操作");
    assert.include(composed, "- 禁止泄露测试账号");
    // Unexpired Pause directives were auto-restored; expired one was NOT restored.
    assert.include(composed, "- Pause: ct-studio until 2026-12-20");
    assert.include(composed, "- Pause: all");
    assert.notInclude(composed, "expired-repo");

    // Empty custom output without active pauses returns clean protectedPrefix without ## 自定义规则
    const cleared = composeGuardrailsMarkdown(DEFAULT_GUARDRAILS_TEMPLATE, "", {
      previousCustomSection: "- Pause: expired-repo until 2026-12-01",
      nowIso: "2026-12-10T10:00:00.000Z",
    });
    assert.strictEqual(cleared, DEFAULT_GUARDRAILS_TEMPLATE);
    assert.notInclude(cleared, "## 自定义规则");
  });

  it("deterministically prunes expired Pause directives while keeping active ones and fenced examples", () => {
    const markdown = [
      DEFAULT_GUARDRAILS_TEMPLATE.trimEnd(),
      "",
      "## 自定义规则",
      "",
      "- Pause: old-scope until 2026-12-01",
      "- Pause: active-scope until 2026-12-20",
      "- Example fenced pause:",
      "  ```txt",
      "  - Pause: fenced-old until 2020-01-01",
      "  ```",
    ].join("\n");

    const pruned = pruneExpiredPauseLines(markdown, "2026-12-10T00:00:00.000Z");
    assert.isTrue(pruned.changed);
    assert.notInclude(pruned.markdown, "old-scope");
    assert.include(pruned.markdown, "- Pause: active-scope until 2026-12-20");
    assert.include(pruned.markdown, "- Pause: fenced-old until 2020-01-01");

    const pauseOnlyExpired = [
      DEFAULT_GUARDRAILS_TEMPLATE.trimEnd(),
      "",
      "## 自定义规则",
      "",
      "- Pause: old-scope until 2026-12-01",
      "",
    ].join("\n");
    const prunedEmpty = pruneExpiredPauseLines(pauseOnlyExpired, "2026-12-10T00:00:00.000Z");
    assert.isTrue(prunedEmpty.changed);
    assert.strictEqual(prunedEmpty.markdown, DEFAULT_GUARDRAILS_TEMPLATE);

    const rules = parseProactivePauseRules(pruned.markdown, "2026-12-10T00:00:00.000Z");
    assert.isFalse(rules.pauseAll);
    assert.isTrue(rules.pausedScopes.has("active-scope"));
    assert.isFalse(rules.pausedScopes.has("old-scope"));
  });

  it("compacts unmodified built-in 1..6 rules for injection while preserving user-modified rules verbatim", () => {
    const injectedDefault = renderGuardrailsForInjection(
      DEFAULT_GUARDRAILS_TEMPLATE,
      "2026-12-10T00:00:00.000Z",
    );
    for (const rule of BUILTIN_GUARDRAIL_RULES) {
      assert.include(injectedDefault, rule.compactLine);
      assert.notInclude(injectedDefault, rule.fullLine);
    }
    assert.isBelow(
      Buffer.byteLength(injectedDefault, "utf8"),
      Buffer.byteLength(DEFAULT_GUARDRAILS_TEMPLATE, "utf8") * 0.55,
    );

    // Modify built-in rule #2 manually -> rule #2 stays verbatim while unmodified rules stay compact.
    const modifiedDoc = DEFAULT_GUARDRAILS_TEMPLATE.replace(
      BUILTIN_GUARDRAIL_RULES[1]!.fullLine,
      "2. **主会话对外确认**：任何变更先给 diff 再确认执行。",
    );
    const injectedModified = renderGuardrailsForInjection(modifiedDoc, "2026-12-10T00:00:00.000Z");
    assert.include(injectedModified, "2. **主会话对外确认**：任何变更先给 diff 再确认执行。");
    assert.include(injectedModified, BUILTIN_GUARDRAIL_RULES[0]!.compactLine);
    assert.include(injectedModified, BUILTIN_GUARDRAIL_RULES[2]!.compactLine);
  });

  it("keeps built-in 1..6 locked when handwritten notes appear between them, protects Pause from unclosed fences and date shortening, and preserves blockquotes on prune", () => {
    // P0-2: Handwritten note between built-in #1 and #2 must never unlock built-ins #2..#6
    const withInterleavedNote = [
      "# 个人红线 (Guardrails)",
      "",
      "## 默认红线",
      "",
      BUILTIN_GUARDRAIL_RULES[0]!.fullLine,
      "> 手写补充说明：高风险仓库同样遵守上述红线。",
      "- 临时插在中间的说明",
      BUILTIN_GUARDRAIL_RULES[1]!.fullLine,
      BUILTIN_GUARDRAIL_RULES[5]!.fullLine,
      "",
      "- 真正的自定义红线",
    ].join("\n");
    const splitInterleaved = splitGuardrailsMarkdown(withInterleavedNote);
    assert.include(splitInterleaved.protectedPrefix, BUILTIN_GUARDRAIL_RULES[1]!.fullLine);
    assert.include(splitInterleaved.protectedPrefix, BUILTIN_GUARDRAIL_RULES[5]!.fullLine);
    assert.strictEqual(splitInterleaved.customSection, "- 真正的自定义红线");

    // P1-8a + P2-2: Unclosed code fence closes before restoring active Pause; permanent Pause wins over shortened until
    const composed = composeGuardrailsMarkdown(
      DEFAULT_GUARDRAILS_TEMPLATE,
      "- 保留规则\n```md\n未闭合示例",
      {
        previousCustomSection: "- Pause: all\n- Pause: ct-studio until 2026-12-30",
        nowIso: "2026-12-10T00:00:00.000Z",
      },
    );
    const pauseRules = parseProactivePauseRules(composed, "2026-12-10T00:00:00.000Z");
    assert.isTrue(pauseRules.pauseAll);
    assert.isTrue(pauseRules.pausedScopes.has("ct-studio"));

    const composedShortened = composeGuardrailsMarkdown(
      DEFAULT_GUARDRAILS_TEMPLATE,
      "- Pause: all until 2026-12-11",
      {
        previousCustomSection: "- Pause: all",
        nowIso: "2026-12-10T00:00:00.000Z",
      },
    );
    assert.include(composedShortened, "- Pause: all\n");

    // P1-8b: pruneExpiredPauseLines preserves blockquote inside custom section
    const withBlockquoteAndExpiredPause = [
      DEFAULT_GUARDRAILS_TEMPLATE.trimEnd(),
      "",
      "## 自定义规则",
      "",
      "> 重要说明：保留此备注。",
      "- Pause: old-scope until 2026-12-01",
    ].join("\n");
    const prunedWithQuote = pruneExpiredPauseLines(
      withBlockquoteAndExpiredPause,
      "2026-12-10T00:00:00.000Z",
    );
    assert.isTrue(prunedWithQuote.changed);
    assert.include(prunedWithQuote.markdown, "> 重要说明：保留此备注。");
    assert.notInclude(prunedWithQuote.markdown, "old-scope");

    // P1-8c: Custom-only handwritten file preserves `## 自定义规则` heading after compose
    const customOnly = "## 自定义规则\n\n- 规则 A\n";
    const splitCustomOnly = splitGuardrailsMarkdown(customOnly);
    const recomposedCustomOnly = composeGuardrailsMarkdown(
      splitCustomOnly.protectedPrefix,
      "- 规则 B",
      { previousCustomSection: splitCustomOnly.customSection },
    );
    assert.include(recomposedCustomOnly, "## 自定义规则");
    assert.strictEqual(splitGuardrailsMarkdown(recomposedCustomOnly).hasCustomRules, true);
  });
});
