import { T, useGT, useMessages, Var } from "gt-react";
import type { Element as HastElement } from "hast";
import type { Components } from "hast-util-to-jsx-runtime";
import {
  ActivityIcon,
  AlertCircleIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  Code2Icon,
  EyeIcon,
  EyeOffIcon,
  ImageIcon,
  LayersIcon,
  PauseCircleIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  Trash2Icon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import {
  formatDateTimeTimestamp,
  formatDayAwareTimestamp,
  formatRelativeTimeLabel,
} from "../../timestampFormat";
import { createMarkdownRenderer } from "../chat/markdownRenderer";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type {
  PersonalLesson,
  PersonalLessonPatchInput,
  PersonalLessonRecallSummary,
  PersonalLessonStatus,
  PersonalNoteTarget,
  PersonalOverviewMemory,
} from "./personalApiClient";
import {
  filterCognitionByQuery,
  filterStructuredLessons,
  formatLessonKeywordsInput,
  formatShortLessonDate,
  getLessonCardDisplay,
  getScopeItemsForStatus,
  parseGuardrailsDocument,
  parseLessonDocument,
  parseLessonKeywordsInput,
  parseProfileDocument,
  type ParsedGuardrailSection,
  type ParsedLessonItem,
  type ParsedPauseRule,
} from "./personalCognition.logic";

export type CognitionViewMode = "reader" | "raw";

export interface PersonalCognitionAddRequest {
  readonly target: Exclude<PersonalNoteTarget, "working">;
  readonly scope: string;
  readonly heading: string;
}

export interface PersonalCognitionViewProps {
  readonly memory: PersonalOverviewMemory | null;
  readonly lessonStats?: PersonalLessonRecallSummary | null;
  readonly loading?: boolean;
  readonly onRetry?: () => void;
  readonly timestampFormat: "locale" | "12-hour" | "24-hour";
  readonly onAddFeedback: (request: PersonalCognitionAddRequest) => void;
  readonly onUpdateLesson?: (id: string, patch: PersonalLessonPatchInput) => Promise<void> | void;
  readonly onDeleteLesson?: (id: string) => Promise<void> | void;
  readonly searchQuery?: string;
  readonly onSearchQueryChange?: (query: string) => void;
  readonly viewMode?: CognitionViewMode;
  readonly onViewModeChange?: (mode: CognitionViewMode) => void;
  readonly selectedScope?: string;
  readonly onSelectedScopeChange?: (scope: string) => void;
  readonly now?: Date;
}

const SAFE_PROTOCOL_RE = /^(?:https?|mailto)$/i;
const EXTERNAL_HTTP_URL_RE = /^https?:\/\//i;

function sanitizeMarkdownUrl(url: string): string {
  const trimmed = url.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const colon = trimmed.indexOf(":");
  if (colon === -1) {
    return trimmed;
  }
  const slash = trimmed.indexOf("/");
  const query = trimmed.indexOf("?");
  const hash = trimmed.indexOf("#");
  if (
    (slash !== -1 && colon > slash) ||
    (query !== -1 && colon > query) ||
    (hash !== -1 && colon > hash)
  ) {
    return trimmed;
  }
  return SAFE_PROTOCOL_RE.test(trimmed.slice(0, colon)) ? trimmed : "";
}

type WithHastNode<T> = T & { readonly node?: HastElement | undefined };

const COGNITION_MARKDOWN_COMPONENTS: Partial<Components> = {
  p: function CognitionParagraph({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"p">>) {
    return (
      <p className={cn("leading-relaxed [&:not(:first-child)]:mt-1.5", className)} {...props} />
    );
  },
  strong: function CognitionStrong({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"strong">>) {
    return <strong className={cn("font-semibold text-foreground", className)} {...props} />;
  },
  em: function CognitionEm({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"em">>) {
    return <em className={cn("italic", className)} {...props} />;
  },
  a: function CognitionLink({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"a">>) {
    return (
      <a
        className={cn(
          "text-primary underline decoration-primary/40 underline-offset-2 transition-colors hover:decoration-primary",
          className,
        )}
        target="_blank"
        rel="noopener noreferrer"
        {...props}
      />
    );
  },
  img: function CognitionImage({
    node: _node,
    src,
    alt,
    title,
    className,
  }: WithHastNode<ComponentProps<"img">>) {
    const safeSrc = typeof src === "string" ? sanitizeMarkdownUrl(src) : "";
    const isExternalHttpUrl = EXTERNAL_HTTP_URL_RE.test(safeSrc);
    const label = alt?.trim() || title?.trim() || safeSrc || "Image";
    const chipClassName = cn(
      "inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-muted/50 px-1.5 py-0.5 align-baseline text-2xs font-medium",
      className,
    );

    if (isExternalHttpUrl) {
      return (
        <a
          href={safeSrc}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            chipClassName,
            "text-primary underline decoration-primary/40 underline-offset-2 transition-colors hover:bg-muted hover:decoration-primary",
          )}
        >
          <ImageIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{label}</span>
        </a>
      );
    }

    return (
      <span className={cn(chipClassName, "text-muted-foreground")}>
        <ImageIcon className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
      </span>
    );
  },
  code: function CognitionCode({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"code">>) {
    return (
      <code
        className={cn(
          "rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-foreground",
          className,
        )}
        {...props}
      />
    );
  },
  pre: function CognitionPre({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"pre">>) {
    return (
      <pre
        className={cn(
          "my-2 overflow-x-auto rounded-lg border border-border/60 bg-muted/50 p-3 font-mono text-xs leading-relaxed text-foreground [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit",
          className,
        )}
        {...props}
      />
    );
  },
  ul: function CognitionUl({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"ul">>) {
    return <ul className={cn("my-1.5 list-disc space-y-1 pl-5", className)} {...props} />;
  },
  ol: function CognitionOl({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"ol">>) {
    return <ol className={cn("my-1.5 list-decimal space-y-1 pl-5", className)} {...props} />;
  },
  li: function CognitionLi({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"li">>) {
    return <li className={cn("leading-relaxed", className)} {...props} />;
  },
  blockquote: function CognitionBlockquote({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"blockquote">>) {
    return (
      <blockquote
        className={cn("my-2 border-l-2 border-border pl-3 text-muted-foreground italic", className)}
        {...props}
      />
    );
  },
  h1: function CognitionH1({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"h1">>) {
    return (
      <h4
        className={cn("mt-3 mb-1.5 text-sm font-semibold text-foreground first:mt-0", className)}
        {...props}
      />
    );
  },
  h2: function CognitionH2({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"h2">>) {
    return (
      <h4
        className={cn("mt-3 mb-1.5 text-xs font-semibold text-foreground first:mt-0", className)}
        {...props}
      />
    );
  },
  h3: function CognitionH3({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"h3">>) {
    return (
      <h5
        className={cn("mt-2.5 mb-1 text-xs font-semibold text-foreground first:mt-0", className)}
        {...props}
      />
    );
  },
  h4: function CognitionH4({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"h4">>) {
    return (
      <h6
        className={cn("mt-2 mb-1 text-xs font-medium text-foreground first:mt-0", className)}
        {...props}
      />
    );
  },
  hr: function CognitionHr({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"hr">>) {
    return <hr className={cn("my-3 border-border/60", className)} {...props} />;
  },
  table: function CognitionTable({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"table">>) {
    return (
      <div className="my-2 overflow-x-auto rounded-lg border border-border/60">
        <table className={cn("w-full border-collapse text-left text-xs", className)} {...props} />
      </div>
    );
  },
  thead: function CognitionThead({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"thead">>) {
    return <thead className={cn("border-b border-border/60 bg-muted/40", className)} {...props} />;
  },
  th: function CognitionTh({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"th">>) {
    return (
      <th className={cn("px-2.5 py-1.5 font-semibold text-foreground", className)} {...props} />
    );
  },
  td: function CognitionTd({
    node: _node,
    className,
    ...props
  }: WithHastNode<ComponentProps<"td">>) {
    return (
      <td
        className={cn("border-t border-border/40 px-2.5 py-1.5 text-foreground/85", className)}
        {...props}
      />
    );
  },
};

const cognitionMarkdownRenderer = createMarkdownRenderer({
  markdown: {
    math: false,
    breaks: true,
    escapeHtml: true,
    insights: false,
    extensions: {},
  },
  components: COGNITION_MARKDOWN_COMPONENTS,
  urlTransform: sanitizeMarkdownUrl,
});

function CognitionMarkdown({
  text,
  linkDefinitions,
  className,
}: {
  readonly text: string;
  readonly linkDefinitions?: string | undefined;
  readonly className?: string | undefined;
}) {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const defs = linkDefinitions?.trim();
  const source = defs && defs.length > 0 ? `${trimmed}\n\n${defs}` : trimmed;
  const entry = cognitionMarkdownRenderer.parse(source);
  cognitionMarkdownRenderer.remember(source, entry);
  return (
    <div
      className={cn("min-w-0 break-words text-xs leading-relaxed text-foreground/85", className)}
    >
      {cognitionMarkdownRenderer.element(entry)}
    </div>
  );
}

function MemoryTimestampValue({
  iso,
  timestampFormat,
}: {
  readonly iso: string | null;
  readonly timestampFormat: "locale" | "12-hour" | "24-hour";
}) {
  const messages = useMessages();
  if (!iso) {
    return (
      <span className="text-muted-foreground">
        <T>Never</T>
      </span>
    );
  }
  const dayAware = formatDayAwareTimestamp(iso, timestampFormat, undefined, undefined, messages);
  const relative = formatRelativeTimeLabel(iso, undefined, messages);
  const full = formatDateTimeTimestamp(iso, timestampFormat);
  const display = dayAware ? (relative ? `${dayAware} · ${relative}` : dayAware) : iso;

  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="cursor-default font-medium text-foreground tabular-nums" />}
      >
        {display}
      </TooltipTrigger>
      <TooltipPopup>{full || iso}</TooltipPopup>
    </Tooltip>
  );
}

function PauseRulesBanner({ pauseRules }: { readonly pauseRules: ReadonlyArray<ParsedPauseRule> }) {
  if (pauseRules.length === 0) {
    return null;
  }
  const hasActive = pauseRules.some((rule) => rule.isActive);

  return (
    <div
      data-slot="cognition-pause-banner"
      className={cn(
        "rounded-xl border px-4 py-3",
        hasActive
          ? "border-warning/40 bg-warning/8 text-foreground"
          : "border-border/60 bg-muted/35 text-muted-foreground",
      )}
    >
      <div className="flex items-start gap-2.5">
        <PauseCircleIcon
          className={cn(
            "mt-0.5 size-4 shrink-0",
            hasActive ? "text-warning-foreground" : "text-muted-foreground",
          )}
        />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              {hasActive ? <T>Active pause rules</T> : <T>Pause rules (expired)</T>}
            </h3>
            <Badge variant={hasActive ? "warning" : "secondary"} size="sm">
              {pauseRules.length}
            </Badge>
          </div>
          <div className="space-y-1.5">
            {pauseRules.map((rule) => (
              <div
                key={rule.id}
                className={cn(
                  "flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs",
                  rule.isActive
                    ? "border-warning/30 bg-background/70 text-foreground"
                    : "border-border/50 bg-background/40 text-muted-foreground",
                )}
              >
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-medium text-foreground">
                  {rule.scope}
                </span>
                {rule.until ? (
                  <span className="tabular-nums">
                    <T>
                      Until <Var>{rule.until}</Var>
                    </T>
                  </span>
                ) : (
                  <span>
                    <T>Indefinite</T>
                  </span>
                )}
                {rule.note ? (
                  <span className="min-w-0 flex-1 text-muted-foreground">{rule.note}</span>
                ) : null}
                <Badge
                  variant={rule.isActive ? "warning" : "secondary"}
                  size="sm"
                  className="ms-auto"
                >
                  {rule.isActive ? <T>Active</T> : <T>Expired</T>}
                </Badge>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function GuardrailSectionBlock({
  section,
  linkDefinitions,
}: {
  readonly section: ParsedGuardrailSection;
  readonly linkDefinitions?: string | undefined;
}) {
  const numberedRules = section.rules.filter((rule) => rule.index !== undefined);
  const customRules = section.rules.filter((rule) => rule.index === undefined);

  return (
    <div className="space-y-3">
      {section.title ? (
        <h4 className="text-xs font-semibold tracking-wide text-muted-foreground">
          {section.title}
        </h4>
      ) : null}

      {numberedRules.length > 0 ? (
        <ol className="space-y-2">
          {numberedRules.map((rule) => (
            <li
              key={rule.id}
              className="flex items-start gap-3 rounded-lg border border-border/50 bg-background/50 px-3.5 py-2.5"
            >
              <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-warning/12 text-2xs font-semibold tabular-nums text-warning-foreground">
                {rule.index}
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                {rule.title ? (
                  <div className="text-xs font-semibold text-foreground">{rule.title}</div>
                ) : null}
                <CognitionMarkdown text={rule.body} linkDefinitions={linkDefinitions} />
              </div>
            </li>
          ))}
        </ol>
      ) : null}

      {customRules.length > 0 ? (
        <div
          className={cn("space-y-2", numberedRules.length > 0 && "border-t border-border/50 pt-3")}
        >
          {numberedRules.length > 0 ? (
            <div className="text-2xs font-medium tracking-wide text-muted-foreground">
              <T>Custom rules</T>
            </div>
          ) : null}
          <ul className="space-y-2">
            {customRules.map((rule) => (
              <li
                key={rule.id}
                className="flex items-start gap-2.5 rounded-lg border border-border/50 bg-background/50 px-3.5 py-2.5"
              >
                <span
                  aria-hidden
                  className="mt-1.5 size-1.5 shrink-0 rounded-full bg-warning-foreground/70"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  {rule.title ? (
                    <div className="text-xs font-semibold text-foreground">{rule.title}</div>
                  ) : null}
                  <CognitionMarkdown text={rule.body} linkDefinitions={linkDefinitions} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {section.extraMarkdown ? (
        <div className="rounded-lg border border-border/40 bg-background/40 px-3.5 py-2.5">
          <CognitionMarkdown text={section.extraMarkdown} linkDefinitions={linkDefinitions} />
        </div>
      ) : null}
    </div>
  );
}

function LessonItemCard({
  item,
  linkDefinitions,
}: {
  readonly item: ParsedLessonItem;
  readonly linkDefinitions?: string | undefined;
}) {
  const hasHeader = Boolean(item.title || item.date || item.section);

  return (
    <article className="rounded-lg border border-border/50 bg-background/50 px-3.5 py-3">
      {hasHeader ? (
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {item.title ? (
              <h4 className="text-xs font-semibold text-foreground">{item.title}</h4>
            ) : null}
            {item.section ? (
              <Badge variant="secondary" size="sm">
                {item.section}
              </Badge>
            ) : null}
          </div>
          {item.date ? (
            <Badge variant="outline" size="sm">
              <span className="font-mono tabular-nums text-muted-foreground">{item.date}</span>
            </Badge>
          ) : null}
        </div>
      ) : null}
      <CognitionMarkdown text={item.body} linkDefinitions={linkDefinitions} />
    </article>
  );
}

function StructuredLessonCard({
  lesson,
  focused = false,
  onUpdateLesson,
  onDeleteLesson,
}: {
  readonly lesson: PersonalLesson;
  readonly focused?: boolean;
  readonly onUpdateLesson?:
    | ((id: string, patch: PersonalLessonPatchInput) => Promise<void> | void)
    | undefined;
  readonly onDeleteLesson?: ((id: string) => Promise<void> | void) | undefined;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draftTitle, setDraftTitle] = useState(lesson.title);
  const [draftScope, setDraftScope] = useState(lesson.scope);
  const [draftBody, setDraftBody] = useState(lesson.body);
  const [draftKeywords, setDraftKeywords] = useState(formatLessonKeywordsInput(lesson.keywords));

  const startEdit = () => {
    setDraftTitle(lesson.title);
    setDraftScope(lesson.scope);
    setDraftBody(lesson.body);
    setDraftKeywords(formatLessonKeywordsInput(lesson.keywords));
    setConfirmingDelete(false);
    setEditing(true);
  };

  const handleSave = async () => {
    if (!onUpdateLesson || busy) {
      return;
    }
    const nextTitle = draftTitle.trim();
    const nextBody = draftBody.trim();
    const nextScope = draftScope.trim() || "global";
    if (nextTitle.length === 0 || nextBody.length === 0) {
      return;
    }
    setBusy(true);
    try {
      await onUpdateLesson(lesson.id, {
        title: nextTitle,
        body: nextBody,
        scope: nextScope,
        keywords: parseLessonKeywordsInput(draftKeywords),
      });
      setEditing(false);
    } catch {
      /* toast shown by parent; preserve draft state */
    } finally {
      setBusy(false);
    }
  };

  const handleToggleArchive = async () => {
    if (!onUpdateLesson || busy) {
      return;
    }
    setBusy(true);
    try {
      await onUpdateLesson(lesson.id, {
        status: lesson.status === "active" ? "archived" : "active",
      });
    } catch {
      /* toast shown by parent; preserve draft state */
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!onDeleteLesson || busy) {
      return;
    }
    setBusy(true);
    try {
      await onDeleteLesson(lesson.id);
      setConfirmingDelete(false);
    } catch {
      /* toast shown by parent; preserve draft state */
    } finally {
      setBusy(false);
    }
  };

  const shortDate = formatShortLessonDate(lesson.updatedAt);

  if (editing) {
    return (
      <article
        data-slot="structured-lesson-card"
        data-lesson-id={lesson.id}
        className="space-y-2.5 rounded-lg border border-primary/40 bg-background/70 px-3.5 py-3"
      >
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <label className="text-2xs font-medium text-muted-foreground">
              <T>Title</T>
            </label>
            <Input
              size="sm"
              value={draftTitle}
              onChange={(event) => setDraftTitle(event.target.value)}
              aria-label={gt`Lesson title`}
            />
          </div>
          <div className="space-y-1">
            <label className="text-2xs font-medium text-muted-foreground">
              <T>Scope</T>
            </label>
            <Input
              size="sm"
              value={draftScope}
              onChange={(event) => setDraftScope(event.target.value)}
              placeholder={gt`global or project slug`}
              aria-label={gt`Lesson scope`}
            />
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">
            <T>Content</T>
          </label>
          <Textarea
            rows={3}
            value={draftBody}
            onChange={(event) => setDraftBody(event.target.value)}
            aria-label={gt`Lesson body`}
          />
        </div>

        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">
            <T>Keywords (comma-separated)</T>
          </label>
          <Input
            size="sm"
            value={draftKeywords}
            onChange={(event) => setDraftKeywords(event.target.value)}
            placeholder={gt`e.g. sqlite, migration, prompt`}
            aria-label={gt`Lesson keywords`}
          />
        </div>

        <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            size="xs"
            disabled={busy || draftTitle.trim().length === 0 || draftBody.trim().length === 0}
            onClick={() => void handleSave()}
          >
            {busy ? <Spinner className="size-3" /> : <CheckIcon className="size-3" />}
            <T>Save</T>
          </Button>
        </div>
      </article>
    );
  }

  const display = getLessonCardDisplay(lesson.title, lesson.body);

  return (
    <article
      data-slot="structured-lesson-card"
      data-lesson-id={lesson.id}
      data-focused={focused ? "true" : undefined}
      className={cn(
        "rounded-lg border px-3.5 py-3 transition-colors",
        lesson.status === "archived"
          ? "border-border/40 bg-muted/25 opacity-90"
          : "border-border/50 bg-background/50",
        focused && "border-primary/60 bg-primary/5 ring-2 ring-primary/40",
      )}
    >
      <div className="mb-1.5 flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {display.showTitle ? (
            <h4 className="text-xs font-semibold text-foreground">{display.title}</h4>
          ) : null}
          {lesson.status === "archived" ? (
            <Badge variant="secondary" size="sm">
              <T>Archived</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Badge variant={lesson.hitCount > 0 ? "secondary" : "outline"} size="sm">
            <span
              className={cn(
                "tabular-nums",
                lesson.hitCount === 0 && "text-muted-foreground opacity-80",
              )}
            >
              <T>
                <Var>{lesson.hitCount}</Var> hits
              </T>
            </span>
          </Badge>
          {shortDate ? (
            <Badge variant="outline" size="sm">
              <span className="font-mono tabular-nums text-muted-foreground">{shortDate}</span>
            </Badge>
          ) : null}
        </div>
      </div>

      {display.body.length > 0 ? <CognitionMarkdown text={display.body} /> : null}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {lesson.keywords.map((keyword) => (
            <span
              key={keyword}
              className="rounded-md border border-border/50 bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
            >
              {keyword}
            </span>
          ))}
        </div>

        {onUpdateLesson || onDeleteLesson ? (
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            {onUpdateLesson ? (
              <Button size="xs" variant="ghost" disabled={busy} onClick={startEdit}>
                <PencilIcon className="size-3" />
                <T>Edit</T>
              </Button>
            ) : null}
            {onUpdateLesson ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void handleToggleArchive()}
              >
                {lesson.status === "active" ? (
                  <>
                    <ArchiveIcon className="size-3" />
                    <T>Archive</T>
                  </>
                ) : (
                  <>
                    <ArchiveRestoreIcon className="size-3" />
                    <T>Restore</T>
                  </>
                )}
              </Button>
            ) : null}
            {onDeleteLesson ? (
              confirmingDelete ? (
                <div className="flex items-center gap-1">
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => void handleDelete()}
                  >
                    {busy ? <Spinner className="size-3" /> : <Trash2Icon className="size-3" />}
                    <T>Confirm delete</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirmingDelete(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                </div>
              ) : (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmingDelete(true)}
                >
                  <Trash2Icon className="size-3" />
                  <T>Delete</T>
                </Button>
              )
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  );
}

function LessonRecallEffectivenessPanel({
  stats,
  lessonById,
  timestampFormat,
  expanded,
  onToggleExpanded,
  onSelectLesson,
}: {
  readonly stats: PersonalLessonRecallSummary;
  readonly lessonById: ReadonlyMap<string, PersonalLesson>;
  readonly timestampFormat: "locale" | "12-hour" | "24-hour";
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onSelectLesson: (lessonId: string) => void;
}) {
  const hitRatePct = Math.round(stats.hitRate * 100);
  const topWithHits = stats.topLessons.filter((item) => item.windowHits > 0);

  return (
    <div
      data-slot="cognition-lesson-effectiveness"
      className="mt-3 rounded-lg border border-border/50 bg-background/40 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <ActivityIcon className="size-3.5 shrink-0 text-primary/80" />
            {stats.totalTurns > 0 ? (
              <span className="tabular-nums">
                <T>
                  <Var>{stats.windowDays}</Var>d recall: <Var>{hitRatePct}</Var>% (
                  <Var>{stats.matchedTurns}</Var>/<Var>{stats.totalTurns}</Var> turns)
                </T>
              </span>
            ) : (
              <span className="tabular-nums">
                <T>
                  <Var>{stats.windowDays}</Var>d recall: 0 turns
                </T>
              </span>
            )}
          </span>
          <span className="tabular-nums">
            <T>
              <Var>{stats.activeLessons}</Var> active · <Var>{stats.archivedLessons}</Var> archived
            </T>
          </span>
          {stats.zeroHitActiveLessons > 0 ? (
            <Badge variant="outline" size="sm">
              <span className="tabular-nums text-muted-foreground">
                <T>
                  <Var>{stats.zeroHitActiveLessons}</Var> zero-hit
                </T>
              </span>
            </Badge>
          ) : null}
        </div>

        <Button
          size="xs"
          variant="ghost"
          aria-expanded={expanded}
          onClick={onToggleExpanded}
          data-slot="cognition-recent-recalls-toggle"
        >
          <span className="tabular-nums">
            <T>
              Recent recalls (<Var>{stats.recentRecalls.length}</Var>)
            </T>
          </span>
          {expanded ? (
            <ChevronUpIcon className="size-3.5" />
          ) : (
            <ChevronDownIcon className="size-3.5" />
          )}
        </Button>
      </div>

      {expanded ? (
        <div
          data-slot="cognition-recent-recalls"
          className="mt-2.5 space-y-2.5 border-t border-border/50 pt-2.5"
        >
          {topWithHits.length > 0 ? (
            <div data-slot="cognition-top-recalled" className="flex flex-wrap items-center gap-1.5">
              <span className="text-2xs font-medium text-muted-foreground">
                <T>
                  Top recalled (<Var>{stats.windowDays}</Var>d):
                </T>
              </span>
              {topWithHits.map((item) =>
                lessonById.has(item.id) ? (
                  <Button
                    key={item.id}
                    size="xs"
                    variant="outline"
                    data-slot="cognition-top-lesson-chip"
                    data-lesson-id={item.id}
                    onClick={() => onSelectLesson(item.id)}
                  >
                    <span className="max-w-44 truncate">{item.title}</span>
                    <span className="ms-1 text-2xs text-muted-foreground tabular-nums">
                      ×{item.windowHits}
                    </span>
                  </Button>
                ) : (
                  <Badge
                    key={item.id}
                    variant="outline"
                    size="sm"
                    data-slot="cognition-top-lesson-deleted"
                    data-lesson-id={item.id}
                  >
                    <span className="max-w-44 truncate text-muted-foreground line-through opacity-70">
                      {item.title}
                    </span>
                    <span className="ms-1 text-2xs text-muted-foreground tabular-nums opacity-70">
                      ×{item.windowHits}
                    </span>
                  </Badge>
                ),
              )}
            </div>
          ) : null}

          {stats.recentRecalls.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>
                No matched recalls in the last <Var>{stats.windowDays}</Var> days.
              </T>
            </p>
          ) : (
            <div className="space-y-2">
              {stats.recentRecalls.map((recall) => (
                <div
                  key={recall.id}
                  data-slot="cognition-recall-row"
                  className="rounded-md border border-border/40 bg-card/50 px-2.5 py-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" size="sm">
                        <span className="font-mono">{recall.scope}</span>
                      </Badge>
                      <MemoryTimestampValue
                        iso={recall.createdAt}
                        timestampFormat={timestampFormat}
                      />
                    </div>
                    <span className="tabular-nums">
                      <T>
                        <Var>{recall.matchedCount}</Var>/<Var>{recall.activeCandidateCount}</Var>{" "}
                        matched
                      </T>
                    </span>
                  </div>
                  {recall.promptSnippet.trim().length > 0 ? (
                    <p className="mt-1 line-clamp-2 break-words text-xs text-foreground/85">
                      {recall.promptSnippet}
                    </p>
                  ) : null}
                  {recall.matchedLessonIds.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1">
                      {recall.matchedLessonIds.map((lessonId) => {
                        const matchedLesson = lessonById.get(lessonId);
                        if (!matchedLesson) {
                          return (
                            <Badge
                              key={lessonId}
                              variant="outline"
                              size="sm"
                              data-slot="cognition-recall-lesson-deleted"
                              data-lesson-id={lessonId}
                            >
                              <span className="max-w-52 truncate font-mono text-2xs text-muted-foreground line-through opacity-70">
                                {lessonId}
                              </span>
                            </Badge>
                          );
                        }
                        return (
                          <Button
                            key={lessonId}
                            size="xs"
                            variant="outline"
                            data-slot="cognition-recall-lesson-chip"
                            data-lesson-id={lessonId}
                            onClick={() => onSelectLesson(lessonId)}
                          >
                            <span className="max-w-52 truncate">{matchedLesson.title}</span>
                          </Button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function PersonalCognitionView({
  memory,
  lessonStats = null,
  loading = false,
  onRetry,
  timestampFormat,
  onAddFeedback,
  onUpdateLesson,
  onDeleteLesson,
  searchQuery: controlledSearchQuery,
  onSearchQueryChange,
  viewMode: controlledViewMode,
  onViewModeChange,
  selectedScope: controlledSelectedScope,
  onSelectedScopeChange,
  now,
}: PersonalCognitionViewProps) {
  const gt = useGT();
  const [internalSearchQuery, setInternalSearchQuery] = useState("");
  const [internalViewMode, setInternalViewMode] = useState<CognitionViewMode>("reader");
  const [internalSelectedScope, setInternalSelectedScope] = useState<string>("global");
  const [lessonStatusFilter, setLessonStatusFilter] = useState<PersonalLessonStatus>("active");
  const [showRecentRecalls, setShowRecentRecalls] = useState(false);
  const [focusedLesson, setFocusedLesson] = useState<{
    readonly id: string;
    readonly seq: number;
  } | null>(null);
  const lessonsSectionRef = useRef<HTMLElement | null>(null);

  const searchQuery = controlledSearchQuery ?? internalSearchQuery;
  const setSearchQuery = onSearchQueryChange ?? setInternalSearchQuery;
  const viewMode = controlledViewMode ?? internalViewMode;
  const setViewMode = onViewModeChange ?? setInternalViewMode;
  const selectedScope = controlledSelectedScope ?? internalSelectedScope;
  const setSelectedScope = onSelectedScopeChange ?? setInternalSelectedScope;

  const handleUserSearchChange = (nextQuery: string) => {
    setFocusedLesson(null);
    setSearchQuery(nextQuery);
  };
  const handleUserScopeChange = (nextScope: string) => {
    setFocusedLesson(null);
    setSelectedScope(nextScope);
  };
  const handleUserStatusChange = (nextStatus: PersonalLessonStatus) => {
    setFocusedLesson(null);
    setLessonStatusFilter(nextStatus);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the jumped-to lesson card DOM node into view
  useEffect(() => {
    if (!focusedLesson) {
      return;
    }
    const container = lessonsSectionRef.current;
    if (!container) {
      return;
    }
    const cards = container.querySelectorAll<HTMLElement>(
      '[data-slot="structured-lesson-card"][data-lesson-id]',
    );
    for (const card of cards) {
      if (card.dataset.lessonId === focusedLesson.id) {
        if (typeof card.scrollIntoView === "function") {
          card.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
        break;
      }
    }
  }, [focusedLesson]);

  if (loading && memory === null) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-xl border border-border/60 bg-card/40 py-14 text-sm text-muted-foreground">
        <Spinner className="size-4" />
        <T>Loading cognition...</T>
      </div>
    );
  }

  if (memory === null) {
    return (
      <div
        data-slot="cognition-unavailable"
        className="rounded-xl border border-border/60 bg-card/40"
      >
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <AlertCircleIcon className="size-5 text-warning-foreground" />
            </EmptyMedia>
            <EmptyTitle>
              <T>Cognition snapshot unavailable</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                Personal Agent memory could not be loaded right now. Try reloading to fetch the
                latest profile, guardrails, and lessons.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          {onRetry ? (
            <Button size="sm" variant="outline" onClick={onRetry}>
              <RefreshCwIcon className="size-3.5" />
              <T>Retry</T>
            </Button>
          ) : null}
        </Empty>
      </div>
    );
  }

  const parsedSnapshot = {
    profile: parseProfileDocument(memory.profile),
    guardrails: parseGuardrailsDocument(memory.guardrails, now),
    lessons: memory.lessons.map((lesson) => parseLessonDocument(lesson.scope, lesson.content)),
  };

  const filtered = filterCognitionByQuery(parsedSnapshot, searchQuery);
  const hasStructuredLessons =
    memory.lessonItems !== undefined &&
    (memory.lessonItems.length > 0 || parsedSnapshot.lessons.every((doc) => doc.isEmpty));
  const structuredLessons = hasStructuredLessons
    ? filterStructuredLessons(memory.lessonItems ?? [], searchQuery)
    : null;

  const availableScopes = hasStructuredLessons
    ? (structuredLessons?.scopes.map((group) => group.scope) ?? [])
    : memory.lessons.map((lesson) => lesson.scope);

  const activeScope =
    availableScopes.length === 0
      ? "global"
      : availableScopes.includes(selectedScope)
        ? selectedScope
        : availableScopes.includes("global")
          ? "global"
          : (availableScopes[0] ?? "global");

  const activeFilteredLesson =
    filtered.lessons.find((entry) => entry.document.scope === activeScope) ?? null;

  const activeStructuredScopeGroup =
    structuredLessons?.scopes.find((group) => group.scope === activeScope) ?? null;
  const activeStructuredItems = activeStructuredScopeGroup
    ? getScopeItemsForStatus(activeStructuredScopeGroup, lessonStatusFilter)
    : [];
  const otherMatchingStructuredScopes =
    structuredLessons?.scopes.filter((group) => {
      if (group.scope === activeScope) {
        return false;
      }
      return lessonStatusFilter === "archived"
        ? group.archivedMatchCount > 0
        : group.activeMatchCount > 0;
    }) ?? [];
  const oppositeLessonStatus: PersonalLessonStatus =
    lessonStatusFilter === "active" ? "archived" : "active";
  const oppositeStatusMatchCount =
    structuredLessons === null
      ? 0
      : oppositeLessonStatus === "archived"
        ? structuredLessons.archivedMatchCount
        : structuredLessons.activeMatchCount;

  const rawLessonScopeCount = parsedSnapshot.lessons.length;
  const activeRawScope =
    parsedSnapshot.lessons.length === 0
      ? "global"
      : parsedSnapshot.lessons.some((lessonDoc) => lessonDoc.scope === activeScope)
        ? activeScope
        : (parsedSnapshot.lessons[0]?.scope ?? "global");
  const activeRawLesson = memory.lessons.find((lesson) => lesson.scope === activeRawScope) ?? null;

  const otherMatchingLessonScopes = filtered.lessons.filter(
    (entry) =>
      entry.document.scope !== activeScope && (entry.matchCount > 0 || entry.descriptionMatched),
  );

  const totalLessonScopes = hasStructuredLessons
    ? (structuredLessons?.scopes.length ?? 0)
    : memory.lessons.length;
  const hasAnyLessonMatches = hasStructuredLessons
    ? (structuredLessons?.totalMatchCount ?? 0) > 0
    : filtered.lessons.some((entry) => entry.matchCount > 0 || entry.descriptionMatched);
  const totalOverallMatches = hasStructuredLessons
    ? filtered.profileMatchCount +
      filtered.guardrailsMatchCount +
      (structuredLessons?.totalMatchCount ?? 0)
    : filtered.totalMatches;
  const showProfileCard =
    !filtered.isFiltering || filtered.profileMatchCount > 0 || filtered.profileDescriptionMatched;
  const showGuardrailsCard =
    !filtered.isFiltering ||
    filtered.guardrails.sections.length > 0 ||
    filtered.guardrailsDescriptionMatched;
  const showLessonsCard = !filtered.isFiltering || hasAnyLessonMatches;

  const lessonById = new Map<string, PersonalLesson>(
    (memory.lessonItems ?? []).map((lesson) => [lesson.id, lesson] as const),
  );
  const handleSelectRecalledLesson = (lessonId: string) => {
    const target = lessonById.get(lessonId);
    if (!target) {
      return;
    }
    if (searchQuery.trim().length > 0) {
      setSearchQuery("");
    }
    setSelectedScope(target.scope);
    setLessonStatusFilter(target.status);
    setFocusedLesson((prev) => ({ id: lessonId, seq: (prev?.seq ?? 0) + 1 }));
  };

  return (
    <div className="space-y-4" data-slot="personal-cognition-view">
      {/* Metadata Strip */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-border/60 bg-card/50 px-4 py-2.5 text-xs">
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <ClockIcon className="size-3.5 shrink-0 text-primary/80" />
          <span>
            <T>Last reflection:</T>
          </span>
          <MemoryTimestampValue iso={memory.lastIncrementalAt} timestampFormat={timestampFormat} />
        </div>

        <div className="flex items-center gap-1.5 text-muted-foreground">
          <LayersIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span>
            <T>Last daily compact:</T>
          </span>
          <MemoryTimestampValue iso={memory.lastDailyCompactAt} timestampFormat={timestampFormat} />
        </div>

        <div className="flex items-center gap-1.5 text-muted-foreground">
          <EyeOffIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span>
            <T>Private threads:</T>
          </span>
          <span className="font-medium text-foreground tabular-nums">
            {memory.optOutThreadCount}
          </span>
        </div>

        <div className="flex items-center gap-1.5 text-muted-foreground">
          <BookOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span>
            <T>Lesson scopes:</T>
          </span>
          <span className="font-medium text-foreground tabular-nums">{totalLessonScopes}</span>
        </div>
      </div>

      {/* Toolbar: Search (Reader mode) + View Mode Toggle + Add Action */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {viewMode === "reader" ? (
          <div className="min-w-52 flex-1 sm:max-w-sm">
            <InputGroup>
              <InputGroupAddon align="inline-start">
                <SearchIcon className="size-3.5 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                type="search"
                value={searchQuery}
                onChange={(event) => handleUserSearchChange(event.target.value)}
                placeholder={gt`Search profile, guardrails, and lessons...`}
                aria-label={gt`Search cognition`}
              />
              {searchQuery.length > 0 ? (
                <InputGroupAddon align="inline-end">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    onClick={() => handleUserSearchChange("")}
                    aria-label={gt`Clear search`}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">
            {filtered.isFiltering ? (
              <T>
                Showing full raw Markdown (Reader filter <Var>{`"${filtered.query}"`}</Var> is
                paused).
              </T>
            ) : (
              <T>Showing full raw Markdown source.</T>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            value={[viewMode]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "reader" || next === "raw") {
                setViewMode(next);
              }
            }}
          >
            <Toggle value="reader">
              <EyeIcon className="size-3.5" />
              <T>Reader</T>
            </Toggle>
            <Toggle value="raw">
              <Code2Icon className="size-3.5" />
              <T>Markdown</T>
            </Toggle>
          </ToggleGroup>

          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              onAddFeedback({
                target: "guardrails",
                scope: "global",
                heading: gt`Add feedback or rule`,
              })
            }
          >
            <PlusIcon className="size-3.5" />
            <T>Add feedback / rule</T>
          </Button>
        </div>
      </div>

      {viewMode === "raw" ? (
        /* Raw Markdown Inspection View */
        <div className="space-y-4" data-slot="cognition-raw-view">
          <section className="rounded-xl border border-border/60 bg-card/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <UserIcon className="size-4 text-primary" />
                <h3 className="text-sm font-semibold text-foreground">
                  <T>Profile</T>
                </h3>
                <span className="font-mono text-2xs text-muted-foreground">profile.md</span>
              </div>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  onAddFeedback({
                    target: "profile",
                    scope: "global",
                    heading: gt`Add profile note`,
                  })
                }
              >
                <PlusIcon className="size-3.5" />
                <T>Add</T>
              </Button>
            </div>
            {memory.profile.trim().length === 0 ? (
              <p className="mt-3 text-xs text-muted-foreground">
                <T>No profile notes recorded yet.</T>
              </p>
            ) : (
              <pre className="mt-3 overflow-x-auto rounded-lg border border-border/50 bg-background/60 p-3.5 font-mono text-xs whitespace-pre-wrap break-words leading-relaxed text-foreground/85">
                {memory.profile.trim()}
              </pre>
            )}
          </section>

          <section className="rounded-xl border border-border/60 bg-card/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldAlertIcon className="size-4 text-warning" />
                <h3 className="text-sm font-semibold text-foreground">
                  <T>Guardrails</T>
                </h3>
                <span className="font-mono text-2xs text-muted-foreground">guardrails.md</span>
              </div>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  onAddFeedback({
                    target: "guardrails",
                    scope: "global",
                    heading: gt`Add guardrail rule`,
                  })
                }
              >
                <PlusIcon className="size-3.5" />
                <T>Add</T>
              </Button>
            </div>
            {memory.guardrails.trim().length === 0 ? (
              <p className="mt-3 text-xs text-muted-foreground">
                <T>No guardrails recorded yet.</T>
              </p>
            ) : (
              <pre className="mt-3 overflow-x-auto rounded-lg border border-border/50 bg-background/60 p-3.5 font-mono text-xs whitespace-pre-wrap break-words leading-relaxed text-foreground/85">
                {memory.guardrails.trim()}
              </pre>
            )}
          </section>

          <section className="rounded-xl border border-border/60 bg-card/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <BookOpenIcon className="size-4 text-muted-foreground" />
                <h3 className="text-sm font-semibold text-foreground">
                  <T>Lessons by scope</T>
                </h3>
                <Badge variant="secondary" size="sm">
                  {rawLessonScopeCount}
                </Badge>
              </div>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  onAddFeedback({
                    target: "lesson",
                    scope: activeRawScope,
                    heading: gt`Add scoped lesson`,
                  })
                }
              >
                <PlusIcon className="size-3.5" />
                <T>Add lesson</T>
              </Button>
            </div>

            {rawLessonScopeCount === 0 ? (
              <p className="mt-3 text-xs text-muted-foreground">
                <T>No scoped lessons recorded yet.</T>
              </p>
            ) : (
              <div className="mt-3 space-y-3">
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  role="tablist"
                  aria-label={gt`Lesson scopes`}
                >
                  {parsedSnapshot.lessons.map((lessonDoc) => {
                    const isSelected = lessonDoc.scope === activeRawScope;
                    return (
                      <Button
                        key={lessonDoc.scope}
                        size="xs"
                        variant={isSelected ? "default" : "outline"}
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() => handleUserScopeChange(lessonDoc.scope)}
                      >
                        <span className="font-mono">{lessonDoc.scope}</span>
                        <span className="ms-1 text-2xs opacity-75 tabular-nums">
                          {lessonDoc.itemCount}
                        </span>
                      </Button>
                    );
                  })}
                </div>

                {activeRawLesson && activeRawLesson.content.trim().length > 0 ? (
                  <pre className="overflow-x-auto rounded-lg border border-border/50 bg-background/60 p-3.5 font-mono text-xs whitespace-pre-wrap break-words leading-relaxed text-foreground/85">
                    {activeRawLesson.content.trim()}
                  </pre>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <T>No lessons recorded for this scope yet.</T>
                  </p>
                )}
              </div>
            )}
          </section>
        </div>
      ) : (
        /* Reader View */
        <div className="space-y-4" data-slot="cognition-reader-view">
          {filtered.isFiltering && totalOverallMatches === 0 ? (
            <div className="rounded-xl border border-border/60 bg-card/40">
              <Empty size="compact">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <SearchIcon className="size-5" />
                  </EmptyMedia>
                  <EmptyTitle>
                    <T>No matching cognition entries</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      No profile notes, guardrails, or lessons matched{" "}
                      <Var>{`"${filtered.query}"`}</Var>.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
                <Button size="sm" variant="outline" onClick={() => handleUserSearchChange("")}>
                  <T>Clear search</T>
                </Button>
              </Empty>
            </div>
          ) : (
            <>
              <PauseRulesBanner pauseRules={filtered.guardrails.pauseRules} />

              {/* Profile Card */}
              {showProfileCard ? (
                <section
                  data-slot="cognition-profile-card"
                  className="rounded-xl border border-border/60 bg-card/60 p-4"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <UserIcon className="mt-0.5 size-4 shrink-0 text-primary" />
                      <div className="min-w-0">
                        <h3 className="text-sm font-semibold text-foreground">
                          <T>Profile</T>
                        </h3>
                        <p className="text-xs text-muted-foreground">
                          {parsedSnapshot.profile.description ?? (
                            <T>Current focus and personal preferences</T>
                          )}
                        </p>
                      </div>
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        onAddFeedback({
                          target: "profile",
                          scope: "global",
                          heading: gt`Add profile note`,
                        })
                      }
                    >
                      <PlusIcon className="size-3.5" />
                      <T>Add</T>
                    </Button>
                  </div>

                  {filtered.profile.isEmpty ? (
                    <p className="mt-3 text-xs text-muted-foreground">
                      <T>No profile notes recorded yet.</T>
                    </p>
                  ) : (
                    <div
                      className={cn(
                        "mt-3.5 grid grid-cols-1 gap-3",
                        filtered.profile.sections.length > 1 && "md:grid-cols-2",
                      )}
                    >
                      {filtered.profile.sections.map((section) => (
                        <div
                          key={section.id}
                          className="rounded-lg border border-border/50 bg-background/50 p-3.5"
                        >
                          {section.title ? (
                            <h4 className="mb-2 text-xs font-semibold text-foreground">
                              {section.title}
                            </h4>
                          ) : null}

                          {section.items.length > 0 ? (
                            <ul className="space-y-2">
                              {section.items.map((item) => (
                                <li key={item.id} className="flex items-start gap-2 text-xs">
                                  <span
                                    aria-hidden
                                    className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary/65"
                                  />
                                  <div className="min-w-0 flex-1 space-y-0.5">
                                    {item.label ? (
                                      <div className="font-semibold text-foreground">
                                        {item.label}
                                      </div>
                                    ) : null}
                                    <CognitionMarkdown
                                      text={item.body}
                                      linkDefinitions={filtered.profile.linkDefinitions}
                                    />
                                  </div>
                                </li>
                              ))}
                            </ul>
                          ) : null}

                          {section.extraMarkdown ? (
                            <div
                              className={cn(
                                section.items.length > 0 &&
                                  "mt-2.5 border-t border-border/40 pt-2.5",
                              )}
                            >
                              <CognitionMarkdown
                                text={section.extraMarkdown}
                                linkDefinitions={filtered.profile.linkDefinitions}
                              />
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              ) : null}

              {/* Guardrails Card */}
              {showGuardrailsCard ? (
                <section
                  data-slot="cognition-guardrails-card"
                  className="rounded-xl border border-border/60 bg-card/60 p-4"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                      <div className="min-w-0">
                        <h3 className="text-sm font-semibold text-foreground">
                          <T>Guardrails</T>
                        </h3>
                        <p className="text-xs text-muted-foreground">
                          {parsedSnapshot.guardrails.description ?? (
                            <T>Hard boundaries and pause rules</T>
                          )}
                        </p>
                      </div>
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        onAddFeedback({
                          target: "guardrails",
                          scope: "global",
                          heading: gt`Add guardrail rule`,
                        })
                      }
                    >
                      <PlusIcon className="size-3.5" />
                      <T>Add</T>
                    </Button>
                  </div>

                  {filtered.guardrails.sections.length === 0 ? (
                    <p className="mt-3 text-xs text-muted-foreground">
                      {filtered.guardrails.pauseRules.length > 0 ? (
                        <T>Only pause rules are currently configured (shown above).</T>
                      ) : (
                        <T>No guardrails recorded yet.</T>
                      )}
                    </p>
                  ) : (
                    <div className="mt-3.5 space-y-4">
                      {filtered.guardrails.sections.map((section) => (
                        <GuardrailSectionBlock
                          key={section.id}
                          section={section}
                          linkDefinitions={filtered.guardrails.linkDefinitions}
                        />
                      ))}
                    </div>
                  )}
                </section>
              ) : null}

              {/* Lessons by Scope Card */}
              {showLessonsCard ? (
                <section
                  ref={lessonsSectionRef}
                  data-slot="cognition-lessons-card"
                  className="rounded-xl border border-border/60 bg-card/60 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <BookOpenIcon className="size-4 text-muted-foreground" />
                      <h3 className="text-sm font-semibold text-foreground">
                        <T>Lessons by scope</T>
                      </h3>
                      <Badge variant="secondary" size="sm">
                        {totalLessonScopes}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {hasStructuredLessons && structuredLessons ? (
                        <ToggleGroup
                          value={[lessonStatusFilter]}
                          onValueChange={(values) => {
                            const next = values[0];
                            if (next === "active" || next === "archived") {
                              handleUserStatusChange(next);
                            }
                          }}
                          aria-label={gt`Lesson status filter`}
                        >
                          <Toggle value="active">
                            <T>Active</T>
                            <span className="ms-1 text-2xs opacity-75 tabular-nums">
                              {structuredLessons.isFiltering
                                ? `${structuredLessons.activeMatchCount}/${structuredLessons.totalActiveCount}`
                                : structuredLessons.totalActiveCount}
                            </span>
                          </Toggle>
                          <Toggle value="archived">
                            <T>Archived</T>
                            <span className="ms-1 text-2xs opacity-75 tabular-nums">
                              {structuredLessons.isFiltering
                                ? `${structuredLessons.archivedMatchCount}/${structuredLessons.totalArchivedCount}`
                                : structuredLessons.totalArchivedCount}
                            </span>
                          </Toggle>
                        </ToggleGroup>
                      ) : null}
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          onAddFeedback({
                            target: "lesson",
                            scope: activeScope,
                            heading: gt`Add scoped lesson`,
                          })
                        }
                      >
                        <PlusIcon className="size-3.5" />
                        <T>Add lesson</T>
                      </Button>
                    </div>
                  </div>

                  {lessonStats ? (
                    <LessonRecallEffectivenessPanel
                      stats={lessonStats}
                      lessonById={lessonById}
                      timestampFormat={timestampFormat}
                      expanded={showRecentRecalls}
                      onToggleExpanded={() => setShowRecentRecalls((prev) => !prev)}
                      onSelectLesson={handleSelectRecalledLesson}
                    />
                  ) : null}

                  {hasStructuredLessons && structuredLessons ? (
                    structuredLessons.scopes.length === 0 ? (
                      <p className="mt-3 text-xs text-muted-foreground">
                        <T>No scoped lessons recorded yet.</T>
                      </p>
                    ) : (
                      <div className="mt-3.5 space-y-3">
                        <div
                          className="flex flex-wrap items-center gap-1.5"
                          role="tablist"
                          aria-label={gt`Lesson scopes`}
                        >
                          {structuredLessons.scopes.map((group) => {
                            const isSelected = group.scope === activeScope;
                            const totalForStatus =
                              lessonStatusFilter === "archived"
                                ? group.archivedCount
                                : group.activeCount;
                            const matchForStatus =
                              lessonStatusFilter === "archived"
                                ? group.archivedMatchCount
                                : group.activeMatchCount;
                            const mutedNoMatch =
                              (structuredLessons.isFiltering && matchForStatus === 0) ||
                              (!structuredLessons.isFiltering && totalForStatus === 0);
                            return (
                              <Button
                                key={group.scope}
                                size="xs"
                                variant={
                                  isSelected ? "default" : mutedNoMatch ? "ghost-muted" : "outline"
                                }
                                role="tab"
                                aria-selected={isSelected}
                                onClick={() => handleUserScopeChange(group.scope)}
                              >
                                <span className="font-mono">{group.scope}</span>
                                <span className="ms-1 text-2xs opacity-75 tabular-nums">
                                  {structuredLessons.isFiltering
                                    ? `${matchForStatus}/${totalForStatus}`
                                    : totalForStatus}
                                </span>
                              </Button>
                            );
                          })}
                        </div>

                        <div className="space-y-2.5" role="tabpanel">
                          {activeStructuredItems.length > 0 ? (
                            <div className="space-y-2">
                              {activeStructuredItems.map((lesson) => (
                                <StructuredLessonCard
                                  key={lesson.id}
                                  lesson={lesson}
                                  focused={focusedLesson?.id === lesson.id}
                                  onUpdateLesson={onUpdateLesson}
                                  onDeleteLesson={onDeleteLesson}
                                />
                              ))}
                            </div>
                          ) : structuredLessons.isFiltering &&
                            (otherMatchingStructuredScopes.length > 0 ||
                              oppositeStatusMatchCount > 0) ? (
                            <div className="space-y-2 rounded-lg border border-border/50 bg-background/40 px-3.5 py-3 text-xs text-muted-foreground">
                              <p>
                                <T>
                                  No matches in <Var>{activeScope}</Var>.
                                </T>
                              </p>
                              {otherMatchingStructuredScopes.length > 0 ? (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {otherMatchingStructuredScopes.map((group) => (
                                    <Button
                                      key={group.scope}
                                      size="xs"
                                      variant="outline"
                                      onClick={() => handleUserScopeChange(group.scope)}
                                    >
                                      <span className="font-mono">{group.scope}</span>
                                      <span className="ms-1 text-2xs opacity-75 tabular-nums">
                                        {lessonStatusFilter === "archived"
                                          ? `${group.archivedMatchCount}/${group.archivedCount}`
                                          : `${group.activeMatchCount}/${group.activeCount}`}
                                      </span>
                                    </Button>
                                  ))}
                                </div>
                              ) : null}
                              {oppositeStatusMatchCount > 0 ? (
                                <div>
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    onClick={() => handleUserStatusChange(oppositeLessonStatus)}
                                  >
                                    {oppositeLessonStatus === "archived" ? (
                                      <T>
                                        View <Var>{oppositeStatusMatchCount}</Var> archived matches
                                      </T>
                                    ) : (
                                      <T>
                                        View <Var>{oppositeStatusMatchCount}</Var> active matches
                                      </T>
                                    )}
                                  </Button>
                                </div>
                              ) : null}
                            </div>
                          ) : (
                            <p className="text-xs text-muted-foreground">
                              {lessonStatusFilter === "archived" ? (
                                <T>No archived lessons in this scope.</T>
                              ) : (
                                <T>No active lessons in this scope.</T>
                              )}
                            </p>
                          )}
                        </div>
                      </div>
                    )
                  ) : totalLessonScopes === 0 ? (
                    <p className="mt-3 text-xs text-muted-foreground">
                      <T>No scoped lessons recorded yet.</T>
                    </p>
                  ) : (
                    <div className="mt-3.5 space-y-3">
                      <div
                        className="flex flex-wrap items-center gap-1.5"
                        role="tablist"
                        aria-label={gt`Lesson scopes`}
                      >
                        {filtered.lessons.map((entry) => {
                          const isSelected = entry.document.scope === activeScope;
                          const mutedNoMatch = filtered.isFiltering && entry.matchCount === 0;
                          return (
                            <Button
                              key={entry.document.scope}
                              size="xs"
                              variant={
                                isSelected ? "default" : mutedNoMatch ? "ghost-muted" : "outline"
                              }
                              role="tab"
                              aria-selected={isSelected}
                              onClick={() => handleUserScopeChange(entry.document.scope)}
                            >
                              <span className="font-mono">{entry.document.scope}</span>
                              <span className="ms-1 text-2xs opacity-75 tabular-nums">
                                {filtered.isFiltering
                                  ? `${entry.matchCount}/${entry.totalCount}`
                                  : entry.totalCount}
                              </span>
                            </Button>
                          );
                        })}
                      </div>

                      {activeFilteredLesson ? (
                        <div className="space-y-2.5" role="tabpanel">
                          {activeFilteredLesson.document.description ? (
                            <p className="text-xs text-muted-foreground">
                              {activeFilteredLesson.document.description}
                            </p>
                          ) : null}

                          {activeFilteredLesson.document.isEmpty ? (
                            filtered.isFiltering && otherMatchingLessonScopes.length > 0 ? (
                              <div className="rounded-lg border border-border/50 bg-background/40 px-3.5 py-3 text-xs text-muted-foreground">
                                <p>
                                  <T>
                                    No matches in <Var>{activeScope}</Var>. Matches are available in
                                    other scopes:
                                  </T>
                                </p>
                                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                  {otherMatchingLessonScopes.map((entry) => (
                                    <Button
                                      key={entry.document.scope}
                                      size="xs"
                                      variant="outline"
                                      onClick={() => handleUserScopeChange(entry.document.scope)}
                                    >
                                      <span className="font-mono">{entry.document.scope}</span>
                                      <span className="ms-1 text-2xs opacity-75 tabular-nums">
                                        {entry.matchCount}/{entry.totalCount}
                                      </span>
                                    </Button>
                                  ))}
                                </div>
                              </div>
                            ) : (
                              <p className="text-xs text-muted-foreground">
                                <T>No lessons recorded for this scope yet.</T>
                              </p>
                            )
                          ) : (
                            <>
                              {activeFilteredLesson.document.items.length > 0 ? (
                                <div className="space-y-2">
                                  {activeFilteredLesson.document.items.map((item) => (
                                    <LessonItemCard
                                      key={item.id}
                                      item={item}
                                      linkDefinitions={
                                        activeFilteredLesson.document.linkDefinitions
                                      }
                                    />
                                  ))}
                                </div>
                              ) : null}

                              {activeFilteredLesson.document.extraMarkdown ? (
                                <div className="rounded-lg border border-border/50 bg-background/50 px-3.5 py-3">
                                  <CognitionMarkdown
                                    text={activeFilteredLesson.document.extraMarkdown}
                                    linkDefinitions={activeFilteredLesson.document.linkDefinitions}
                                  />
                                </div>
                              ) : null}
                            </>
                          )}
                        </div>
                      ) : null}
                    </div>
                  )}
                </section>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}
