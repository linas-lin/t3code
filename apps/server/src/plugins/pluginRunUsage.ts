/**
 * Local-only run token usage aggregation and cached-rate pricing for plugin host callbacks.
 * Reads only local SQLite projection records and disk cache; never makes outbound network calls.
 */
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  createOverrideRateTable,
  parseRateTable,
  priceUsageWithCacheSavings,
  type RateTable,
} from "../usage/usagePricing.ts";

export type PluginHostTokenUsageStatus = "complete" | "partial" | "unavailable";
export type PluginHostTokenPricingSource =
  | "provider_reported"
  | "rate_table_estimated"
  | "unpriced";

export interface PluginHostOtherTokenUsage {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
}

export interface PluginHostMainAgentTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly totalTokens: number;
  readonly providerTurnCount: number;
}

export interface PluginHostSubagentTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly totalTokens: number;
  readonly threadCount: number;
  readonly providerTurnCount: number;
}

export interface PluginHostTokenUsage {
  readonly logicalRunId: string;
  readonly status: PluginHostTokenUsageStatus;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly totalTokens: number;
  readonly costUsd: number | null;
  readonly pricingSource: PluginHostTokenPricingSource;
  readonly provider?: string | null | undefined;
  readonly models?: ReadonlyArray<string> | undefined;
  readonly providerTurnCount: number;
  readonly hasSubagents?: boolean | undefined;
  readonly otherUsage?: PluginHostOtherTokenUsage | undefined;
  readonly mainAgentUsage?: PluginHostMainAgentTokenUsage | undefined;
  readonly subagentUsage?: PluginHostSubagentTokenUsage | undefined;
}

export interface ChildThreadUsageRecords {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
}

export interface LogicalRunChain {
  readonly logicalRunId: string;
  readonly finalRun: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly chainIds: ReadonlySet<string>;
}

const MAX_SUBAGENT_AGGREGATION_DEPTH = 4;

const TERMINAL_SUBAGENT_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "error",
  "interrupted",
  "stopped",
]);

function buildDelegatedParentRunMap(
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages?: ReadonlyArray<OrchestrationV2ConversationMessage>,
): ReadonlyMap<string, string> {
  const parentByRunId = new Map<string, string>();
  if (!messages || messages.length === 0) return parentByRunId;

  const messageById = new Map<string, OrchestrationV2ConversationMessage>();
  for (const msg of messages) {
    messageById.set(msg.id, msg);
    if (msg.runId && msg.delegatedCompletion?.parentRunId && !parentByRunId.has(msg.runId)) {
      parentByRunId.set(msg.runId, msg.delegatedCompletion.parentRunId);
    }
  }
  for (const run of runs) {
    if (parentByRunId.has(run.id)) continue;
    const triggerMsg = messageById.get(run.userMessageId);
    if (triggerMsg?.delegatedCompletion?.parentRunId) {
      parentByRunId.set(run.id, triggerMsg.delegatedCompletion.parentRunId);
    }
  }
  return parentByRunId;
}

function getLogicalParentRunId(
  run: OrchestrationV2Run,
  delegatedParentByRunId: ReadonlyMap<string, string>,
): string | null {
  return (
    run.restartContinuationOfRunId ??
    run.usageLimitContinuationOfRunId ??
    delegatedParentByRunId.get(run.id) ??
    null
  );
}

/**
 * Resolves the full logical run chain containing `anchorRun` by walking backward to the
 * original user-triggered root run (`logicalRunId`) and forward through all restart,
 * usage-limit, and delegated-completion wake continuations.
 */
export function resolveLogicalRunChain(
  runs: ReadonlyArray<OrchestrationV2Run>,
  anchorRun: OrchestrationV2Run,
  messages?: ReadonlyArray<OrchestrationV2ConversationMessage>,
): LogicalRunChain {
  const byId = new Map<string, OrchestrationV2Run>();
  for (const run of runs) {
    byId.set(run.id, run);
  }
  const delegatedParentByRunId = buildDelegatedParentRunMap(runs, messages);

  // 1. Walk backward to the root run (guarding against cycles).
  const visitedBack = new Set<string>([anchorRun.id]);
  let root = anchorRun;
  for (let hops = 0; hops < runs.length; hops += 1) {
    const parentId = getLogicalParentRunId(root, delegatedParentByRunId);
    if (!parentId || visitedBack.has(parentId)) break;
    const parent = byId.get(parentId);
    if (!parent) break;
    visitedBack.add(parent.id);
    root = parent;
  }

  // 2. Walk forward from root through all continuations and delegated-completion wakes.
  const chainIds = new Set<string>([root.id]);
  const ordered: OrchestrationV2Run[] = [root];
  const queue: OrchestrationV2Run[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = runs
      .filter(
        (candidate) =>
          !chainIds.has(candidate.id) &&
          getLogicalParentRunId(candidate, delegatedParentByRunId) === current.id,
      )
      .toSorted((left, right) => left.ordinal - right.ordinal);
    for (const child of children) {
      chainIds.add(child.id);
      ordered.push(child);
      queue.push(child);
    }
  }

  ordered.sort((left, right) => left.ordinal - right.ordinal);
  const finalRun = ordered[ordered.length - 1] ?? anchorRun;
  return {
    logicalRunId: root.id,
    finalRun,
    runs: ordered,
    chainIds,
  };
}

function nonNegativeInt(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function toEpochMs(value: DateTime.Utc | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return DateTime.toEpochMillis(value);
}

function isSubagentTerminal(subagent: OrchestrationV2Subagent): boolean {
  const deliveryState = subagent.completionDelivery?.state;
  if (deliveryState === "pending" || deliveryState === "claimed") {
    return false;
  }
  const status = (subagent as { readonly status?: unknown }).status;
  if (typeof status !== "string") return true;
  return TERMINAL_SUBAGENT_STATUSES.has(status.trim().toLowerCase());
}

export interface AggregateRunTokenUsageInput {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly anchorRun: OrchestrationV2Run;
  readonly isTerminal: boolean;
  readonly rateTable: RateTable;
  readonly priceOverrides?: RateTable | undefined;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
  readonly childThreads?: ReadonlyMap<string, ChildThreadUsageRecords> | undefined;
}

interface TurnAccountingAccumulator {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  hasCachedField: boolean;
  hasCacheCreationField: boolean;
  hasReasoningField: boolean;
  usableTurns: number;
  totalTurns: number;
  anyPartialTurn: boolean;
  anyUnavailableTurn: boolean;
  hasSubagents: boolean;
  otherInputTokens: number;
  otherOutputTokens: number;
  hasOtherUsage: boolean;
  totalCostUsd: number;
  allTurnsPriced: boolean;
  anyTurnPriced: boolean;
}

function createTurnAccumulator(): TurnAccountingAccumulator {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    hasCachedField: false,
    hasCacheCreationField: false,
    hasReasoningField: false,
    usableTurns: 0,
    totalTurns: 0,
    anyPartialTurn: false,
    anyUnavailableTurn: false,
    hasSubagents: false,
    otherInputTokens: 0,
    otherOutputTokens: 0,
    hasOtherUsage: false,
    totalCostUsd: 0,
    allTurnsPriced: true,
    anyTurnPriced: false,
  };
}

function accountProviderTurn(params: {
  readonly turn: OrchestrationV2ProviderTurn;
  readonly fallbackModel: string | null;
  readonly acc: TurnAccountingAccumulator;
  readonly modelSet: Set<string>;
  readonly rateTable: RateTable;
  readonly priceOverrides: RateTable | undefined;
}): void {
  const { turn, fallbackModel, acc, modelSet, rateTable, priceOverrides } = params;
  acc.totalTurns += 1;

  const usage = turn.turnTokenUsage;
  if (!usage || usage.usageStatus === "unavailable") {
    acc.anyUnavailableTurn = true;
    return;
  }
  if (usage.usageStatus === "partial") {
    acc.anyPartialTurn = true;
  }

  acc.usableTurns += 1;

  const inputTokens = nonNegativeInt(usage.inputTokens);
  const outputTokens = nonNegativeInt(usage.outputTokens);
  const cachedInputTokens = nonNegativeInt(usage.cachedInputTokens);
  const cacheCreationTokens = nonNegativeInt(usage.cacheCreationTokens);
  const reasoningTokens = nonNegativeInt(usage.reasoningTokens);

  acc.inputTokens += inputTokens;
  acc.outputTokens += outputTokens;
  if (usage.cachedInputTokens !== undefined) {
    acc.cachedInputTokens += cachedInputTokens;
    acc.hasCachedField = true;
  }
  if (usage.cacheCreationTokens !== undefined) {
    acc.cacheCreationTokens += cacheCreationTokens;
    acc.hasCacheCreationField = true;
  }
  if (usage.reasoningTokens !== undefined) {
    acc.reasoningTokens += reasoningTokens;
    acc.hasReasoningField = true;
  }
  if (usage.hasSubagents) {
    acc.hasSubagents = true;
  }

  if (usage.otherUsage) {
    const oi = nonNegativeInt(usage.otherUsage.inputTokens);
    const oo = nonNegativeInt(usage.otherUsage.outputTokens);
    if (oi > 0 || oo > 0) {
      acc.otherInputTokens += oi;
      acc.otherOutputTokens += oo;
      acc.hasOtherUsage = true;
      // `otherUsage` does not carry per-model attribution, so total cost cannot be fully priced.
      acc.allTurnsPriced = false;
    }
  }

  const turnModels: string[] = [];
  if (Array.isArray(usage.models) && usage.models.length > 0) {
    for (const m of usage.models) {
      const trimmed = m.trim();
      if (trimmed.length > 0) {
        turnModels.push(trimmed);
        modelSet.add(trimmed);
      }
    }
  } else if (typeof turn.model === "string" && turn.model.trim().length > 0) {
    const trimmed = turn.model.trim();
    turnModels.push(trimmed);
    modelSet.add(trimmed);
  } else if (fallbackModel && fallbackModel.trim().length > 0) {
    const trimmed = fallbackModel.trim();
    turnModels.push(trimmed);
    modelSet.add(trimmed);
  }

  const turnHasTokens = inputTokens > 0 || outputTokens > 0;
  if (turnHasTokens) {
    const uniqueTurnModels = [...new Set(turnModels)];
    if (uniqueTurnModels.length === 1) {
      const model = uniqueTurnModels[0]!;
      const uncachedInputTokens = Math.max(
        0,
        inputTokens - cachedInputTokens - cacheCreationTokens,
      );
      const priced = priceUsageWithCacheSavings(
        rateTable,
        {
          model,
          totals: {
            uncachedInputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens,
          },
          speed: "standard",
          modelCalls: 1,
          reportedCostUsd: null,
        },
        priceOverrides,
      );
      if (priced.costSource === "unpriced") {
        acc.allTurnsPriced = false;
      } else {
        acc.totalCostUsd += priced.costUsd;
        acc.anyTurnPriced = true;
      }
    } else {
      acc.allTurnsPriced = false;
    }
  }
}

/**
 * Collects child-thread IDs associated with the logical run chain's subagents.
 * Used by callers to preload `childThreads` before calling the pure `aggregateRunTokenUsage`.
 */
export function listLogicalChainSubagentThreadIds(params: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly anchorRun: OrchestrationV2Run;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
}): ReadonlyArray<string> {
  if (!params.subagents || params.subagents.length === 0) return [];
  const chain = resolveLogicalRunChain(params.runs, params.anchorRun, params.messages);
  const ids = new Set<string>();
  for (const subagent of params.subagents) {
    if (subagent.runId && chain.chainIds.has(subagent.runId) && subagent.childThreadId) {
      ids.add(subagent.childThreadId);
    }
  }
  return [...ids];
}

/**
 * Aggregates deduplicated per-turn usage across a logical run chain and its subagent child threads.
 * Top-level totals combine main + subagent + otherUsage; `mainAgentUsage` isolates parent turns.
 */
export function aggregateRunTokenUsage(input: AggregateRunTokenUsageInput): PluginHostTokenUsage {
  const chain = resolveLogicalRunChain(input.runs, input.anchorRun, input.messages);
  const runById = new Map<string, OrchestrationV2Run>();
  for (const run of chain.runs) {
    runById.set(run.id, run);
  }

  const attemptsById = new Map<string, OrchestrationV2RunAttempt>();
  for (const attempt of input.attempts) {
    if (chain.chainIds.has(attempt.runId)) {
      attemptsById.set(attempt.id, attempt);
    }
  }

  const seenTurnIds = new Set<string>();
  const matchedTurns: OrchestrationV2ProviderTurn[] = [];
  for (const turn of input.providerTurns) {
    if (turn.runAttemptId === null || !attemptsById.has(turn.runAttemptId)) continue;
    if (seenTurnIds.has(turn.id)) continue;
    seenTurnIds.add(turn.id);
    matchedTurns.push(turn);
  }

  const mainAcc = createTurnAccumulator();
  const subAcc = createTurnAccumulator();
  const modelSet = new Set<string>();
  let providerId: string | null = chain.finalRun.providerInstanceId ?? null;

  for (const turn of matchedTurns) {
    const attempt = turn.runAttemptId !== null ? attemptsById.get(turn.runAttemptId) : undefined;
    const run = attempt ? runById.get(attempt.runId) : undefined;
    if (!providerId && attempt?.providerInstanceId) {
      providerId = attempt.providerInstanceId;
    }
    accountProviderTurn({
      turn,
      fallbackModel:
        typeof run?.modelSelection?.model === "string" ? run.modelSelection.model : null,
      acc: mainAcc,
      modelSet,
      rateTable: input.rateTable,
      priceOverrides: input.priceOverrides,
    });
  }

  const chainSubagents = (input.subagents ?? []).filter(
    (subagent) => subagent.runId !== null && chain.chainIds.has(subagent.runId),
  );
  let hasSubagents = mainAcc.hasSubagents || chainSubagents.length > 0;
  let anyIncompleteSubagent = false;
  let hasUnaccountedNativeSubagent = false;
  const accountedSubagentThreadIds = new Set<string>();

  // Parent chain time bounds for disambiguating shared provider_native subagent threads.
  const chainStartMsCandidates = chain.runs
    .map((r) => toEpochMs(r.startedAt ?? r.requestedAt))
    .filter((v): v is number => v !== null);
  const chainEndMsCandidates = chain.runs
    .map((r) => toEpochMs(r.completedAt))
    .filter((v): v is number => v !== null);
  const parentMinStartMs =
    chainStartMsCandidates.length > 0 ? Math.min(...chainStartMsCandidates) : null;
  const parentMaxEndMs = chainEndMsCandidates.length > 0 ? Math.max(...chainEndMsCandidates) : null;

  const nativeChildShareCount = new Map<string, number>();
  const countNativeSubagents = (list?: ReadonlyArray<OrchestrationV2Subagent>): void => {
    for (const sub of list ?? []) {
      if (sub.origin === "provider_native" && sub.childThreadId) {
        nativeChildShareCount.set(
          sub.childThreadId,
          (nativeChildShareCount.get(sub.childThreadId) ?? 0) + 1,
        );
      }
    }
  };
  countNativeSubagents(input.subagents);
  if (input.childThreads) {
    for (const childRec of input.childThreads.values()) {
      countNativeSubagents(childRec.subagents);
    }
  }

  const visitedChildRunKeys = new Set<string>();
  const visitedChildTurnIds = new Set<string>();

  const aggregateChildSubagents = (
    parentSubagents: ReadonlyArray<OrchestrationV2Subagent>,
    parentHasOtherUsage: boolean,
    parentWindowStartMs: number | null,
    parentWindowEndMs: number | null,
    depth: number,
  ): void => {
    if (depth > MAX_SUBAGENT_AGGREGATION_DEPTH) {
      if (parentSubagents.length > 0) anyIncompleteSubagent = true;
      return;
    }

    for (const subagent of parentSubagents) {
      hasSubagents = true;
      if (!isSubagentTerminal(subagent)) {
        anyIncompleteSubagent = true;
      }
      const childThreadId = subagent.childThreadId;

      if (subagent.origin === "app_owned") {
        if (!childThreadId) {
          anyIncompleteSubagent = true;
          continue;
        }
        const childRecords = input.childThreads?.get(childThreadId);
        if (!childRecords) {
          anyIncompleteSubagent = true;
          continue;
        }
        // Match only runs belonging to this delegatedTaskId so reusing childThreadId in later turns never double-counts.
        let matchingAnchors = childRecords.runs.filter((r) => r.delegatedTaskId === subagent.id);
        if (matchingAnchors.length === 0 && childRecords.runs.length > 0) {
          // Legacy fallback: only when childThread has a single root run chain with no delegatedTaskId attribution.
          const rootIds = new Set(
            childRecords.runs.map(
              (r) =>
                resolveLogicalRunChain(childRecords.runs, r, childRecords.messages).logicalRunId,
            ),
          );
          const anyTagged = childRecords.runs.some((r) => r.delegatedTaskId !== undefined);
          if (!anyTagged && rootIds.size === 1) {
            matchingAnchors = [childRecords.runs[0]!];
          }
        }
        if (matchingAnchors.length === 0) {
          anyIncompleteSubagent = true;
          continue;
        }

        const childChainIds = new Set<string>();
        const childRunById = new Map<string, OrchestrationV2Run>();
        const childWindowStarts: number[] = [];
        const childWindowEnds: number[] = [];
        for (const anchor of matchingAnchors) {
          const childChain = resolveLogicalRunChain(
            childRecords.runs,
            anchor,
            childRecords.messages,
          );
          const key = `${childThreadId}:${childChain.logicalRunId}`;
          if (visitedChildRunKeys.has(key)) continue;
          visitedChildRunKeys.add(key);
          for (const cr of childChain.runs) {
            childChainIds.add(cr.id);
            childRunById.set(cr.id, cr);
            if (
              cr.status !== "completed" &&
              cr.status !== "failed" &&
              cr.status !== "cancelled" &&
              cr.status !== "interrupted"
            ) {
              anyIncompleteSubagent = true;
            }
            const sMs = toEpochMs(cr.startedAt ?? cr.requestedAt);
            const eMs = toEpochMs(cr.completedAt);
            if (sMs !== null) childWindowStarts.push(sMs);
            if (eMs !== null) childWindowEnds.push(eMs);
          }
        }

        if (childChainIds.size === 0) continue;

        const childAttemptsById = new Map<string, OrchestrationV2RunAttempt>();
        for (const att of childRecords.attempts) {
          if (childChainIds.has(att.runId)) {
            childAttemptsById.set(att.id, att);
          }
        }

        let matchedChildTurns = 0;
        let childUsableTurns = 0;
        let childHasOtherUsage = false;
        for (const turn of childRecords.providerTurns) {
          if (turn.runAttemptId === null || !childAttemptsById.has(turn.runAttemptId)) continue;
          const turnKey = `${childThreadId}:${turn.id}`;
          if (visitedChildTurnIds.has(turnKey)) continue;
          visitedChildTurnIds.add(turnKey);
          matchedChildTurns += 1;
          const beforeUsable = subAcc.usableTurns;
          const beforeOtherIn = subAcc.otherInputTokens;
          const beforeOtherOut = subAcc.otherOutputTokens;
          const att = childAttemptsById.get(turn.runAttemptId);
          const cr = att ? childRunById.get(att.runId) : undefined;
          accountProviderTurn({
            turn,
            fallbackModel:
              typeof cr?.modelSelection?.model === "string"
                ? cr.modelSelection.model
                : (subagent.executedModel ?? subagent.model ?? null),
            acc: subAcc,
            modelSet,
            rateTable: input.rateTable,
            priceOverrides: input.priceOverrides,
          });
          if (subAcc.usableTurns > beforeUsable) childUsableTurns += 1;
          if (
            subAcc.otherInputTokens > beforeOtherIn ||
            subAcc.otherOutputTokens > beforeOtherOut
          ) {
            childHasOtherUsage = true;
          }
        }
        if (childUsableTurns > 0) {
          accountedSubagentThreadIds.add(childThreadId);
        }
        if (matchedChildTurns === 0 || childUsableTurns < matchedChildTurns) {
          anyIncompleteSubagent = true;
        }

        const nestedSubagents = (childRecords.subagents ?? []).filter(
          (nested) => nested.runId !== null && childChainIds.has(nested.runId),
        );
        if (nestedSubagents.length > 0) {
          aggregateChildSubagents(
            nestedSubagents,
            childHasOtherUsage,
            childWindowStarts.length > 0 ? Math.min(...childWindowStarts) : null,
            childWindowEnds.length > 0 ? Math.max(...childWindowEnds) : null,
            depth + 1,
          );
        }
      } else {
        // `provider_native` subagent:
        // If parent already reported non-zero `otherUsage` (e.g. Claude), do not also add child turns to prevent double-counting.
        if (parentHasOtherUsage) {
          continue;
        }
        if (!childThreadId) {
          hasUnaccountedNativeSubagent = true;
          continue;
        }
        const childRecords = input.childThreads?.get(childThreadId);
        if (!childRecords) {
          hasUnaccountedNativeSubagent = true;
          continue;
        }
        const nativeTurns = childRecords.providerTurns.filter((t) => t.runAttemptId === null);
        if (nativeTurns.length === 0) {
          hasUnaccountedNativeSubagent = true;
          continue;
        }
        const sharedAcrossParents = (nativeChildShareCount.get(childThreadId) ?? 0) > 1;
        let selectedTurns = nativeTurns;
        if (sharedAcrossParents) {
          if (parentWindowStartMs === null || parentWindowEndMs === null) {
            anyIncompleteSubagent = true;
            continue;
          }
          selectedTurns = nativeTurns.filter((t) => {
            const ts = toEpochMs(t.completedAt ?? t.startedAt);
            return ts !== null && ts >= parentWindowStartMs && ts <= parentWindowEndMs;
          });
          if (selectedTurns.length === 0) {
            anyIncompleteSubagent = true;
            continue;
          }
        }
        let nativeUsable = 0;
        for (const turn of selectedTurns) {
          const turnKey = `${childThreadId}:${turn.id}`;
          if (visitedChildTurnIds.has(turnKey)) continue;
          visitedChildTurnIds.add(turnKey);
          const beforeUsable = subAcc.usableTurns;
          accountProviderTurn({
            turn,
            fallbackModel: subagent.executedModel ?? subagent.model ?? null,
            acc: subAcc,
            modelSet,
            rateTable: input.rateTable,
            priceOverrides: input.priceOverrides,
          });
          if (subAcc.usableTurns > beforeUsable) nativeUsable += 1;
        }
        if (nativeUsable > 0) {
          accountedSubagentThreadIds.add(childThreadId);
        } else {
          hasUnaccountedNativeSubagent = true;
        }
      }
    }
  };

  if (chainSubagents.length > 0) {
    aggregateChildSubagents(
      chainSubagents,
      mainAcc.hasOtherUsage,
      parentMinStartMs,
      parentMaxEndMs,
      1,
    );
  } else if (mainAcc.hasSubagents && !mainAcc.hasOtherUsage) {
    // Provider flagged `hasSubagents: true` without child records or `otherUsage` (e.g. opaque ACP/Copilot native subagents).
    hasUnaccountedNativeSubagent = true;
  }

  // Fallback model attribution from the final run when no turn reported a model yet.
  if (modelSet.size === 0 && typeof chain.finalRun.modelSelection?.model === "string") {
    const trimmed = chain.finalRun.modelSelection.model.trim();
    if (trimmed.length > 0) modelSet.add(trimmed);
  }

  const totalOtherInput = mainAcc.otherInputTokens + subAcc.otherInputTokens;
  const totalOtherOutput = mainAcc.otherOutputTokens + subAcc.otherOutputTokens;
  const hasOtherUsage = mainAcc.hasOtherUsage || subAcc.hasOtherUsage;

  const totalInput = mainAcc.inputTokens + subAcc.inputTokens + totalOtherInput;
  const totalOutput = mainAcc.outputTokens + subAcc.outputTokens + totalOtherOutput;
  const totalCached = mainAcc.cachedInputTokens + subAcc.cachedInputTokens;
  const totalCacheCreation = mainAcc.cacheCreationTokens + subAcc.cacheCreationTokens;
  const totalReasoning = mainAcc.reasoningTokens + subAcc.reasoningTokens;
  const hasCachedField = mainAcc.hasCachedField || subAcc.hasCachedField;
  const hasCacheCreationField = mainAcc.hasCacheCreationField || subAcc.hasCacheCreationField;
  const hasReasoningField = mainAcc.hasReasoningField || subAcc.hasReasoningField;

  const totalUsableTurns = mainAcc.usableTurns + subAcc.usableTurns;
  const anyPartialTurn = mainAcc.anyPartialTurn || subAcc.anyPartialTurn;
  const anyUnavailableTurn = mainAcc.anyUnavailableTurn || subAcc.anyUnavailableTurn;

  let status: PluginHostTokenUsageStatus;
  if (!input.isTerminal) {
    status = totalUsableTurns > 0 || hasOtherUsage ? "partial" : "unavailable";
  } else if (totalUsableTurns === 0 && !hasOtherUsage) {
    status = "unavailable";
  } else if (
    anyPartialTurn ||
    anyUnavailableTurn ||
    anyIncompleteSubagent ||
    hasUnaccountedNativeSubagent
  ) {
    status = "partial";
  } else {
    status = "complete";
  }

  const totalTokens = totalInput + totalOutput;
  const allTurnsPriced = mainAcc.allTurnsPriced && subAcc.allTurnsPriced && !hasOtherUsage;
  const anyTurnPriced = mainAcc.anyTurnPriced || subAcc.anyTurnPriced;
  const totalCostUsd = mainAcc.totalCostUsd + subAcc.totalCostUsd;
  const pricingSource: PluginHostTokenPricingSource =
    totalUsableTurns === 0
      ? "unpriced"
      : totalTokens === 0
        ? "rate_table_estimated"
        : allTurnsPriced && anyTurnPriced
          ? "rate_table_estimated"
          : "unpriced";
  const costUsd = pricingSource === "unpriced" ? null : Number(totalCostUsd.toFixed(8));

  const mainAgentUsage: PluginHostMainAgentTokenUsage = {
    inputTokens: mainAcc.inputTokens,
    outputTokens: mainAcc.outputTokens,
    ...(mainAcc.hasCachedField ? { cachedInputTokens: mainAcc.cachedInputTokens } : {}),
    ...(mainAcc.hasCacheCreationField ? { cacheCreationTokens: mainAcc.cacheCreationTokens } : {}),
    ...(mainAcc.hasReasoningField ? { reasoningTokens: mainAcc.reasoningTokens } : {}),
    totalTokens: mainAcc.inputTokens + mainAcc.outputTokens,
    providerTurnCount: matchedTurns.length,
  };

  const subagentUsage: PluginHostSubagentTokenUsage | undefined =
    subAcc.usableTurns > 0
      ? {
          inputTokens: subAcc.inputTokens,
          outputTokens: subAcc.outputTokens,
          ...(subAcc.hasCachedField ? { cachedInputTokens: subAcc.cachedInputTokens } : {}),
          ...(subAcc.hasCacheCreationField
            ? { cacheCreationTokens: subAcc.cacheCreationTokens }
            : {}),
          ...(subAcc.hasReasoningField ? { reasoningTokens: subAcc.reasoningTokens } : {}),
          totalTokens: subAcc.inputTokens + subAcc.outputTokens,
          threadCount: accountedSubagentThreadIds.size,
          providerTurnCount: subAcc.usableTurns,
        }
      : undefined;

  return {
    logicalRunId: chain.logicalRunId,
    status,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    ...(hasCachedField ? { cachedInputTokens: totalCached } : {}),
    ...(hasCacheCreationField ? { cacheCreationTokens: totalCacheCreation } : {}),
    ...(hasReasoningField ? { reasoningTokens: totalReasoning } : {}),
    totalTokens,
    costUsd,
    pricingSource,
    ...(providerId ? { provider: providerId } : {}),
    ...(modelSet.size > 0 ? { models: [...modelSet] } : {}),
    providerTurnCount: matchedTurns.length,
    ...(hasSubagents ? { hasSubagents: true } : {}),
    ...(hasOtherUsage
      ? {
          otherUsage: {
            inputTokens: totalOtherInput,
            outputTokens: totalOtherOutput,
          },
        }
      : {}),
    mainAgentUsage,
    ...(subagentUsage ? { subagentUsage } : {}),
  };
}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Pure local reader for CT Code's cached LiteLLM rate table (`<stateDir>/usage-model-rates.json`).
 * NEVER makes network requests; falls back silently to an empty table if the cache file does not exist.
 */
export function createLocalCachedRateTableReader(
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  stateDir: string,
): {
  readonly read: (
    overrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined,
  ) => Effect.Effect<{
    readonly rateTable: RateTable;
    readonly priceOverrides: RateTable | undefined;
  }>;
} {
  const ratesCachePath = pathService.join(stateDir, "usage-model-rates.json");
  let cachedMtimeMs = -1;
  let cachedSize = -1;
  let cachedTable: RateTable = new Map();

  const readRateTable = Effect.gen(function* () {
    const stat = yield* fs.stat(ratesCachePath).pipe(
      Effect.map((info) => ({
        size: Number(info.size),
        mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
      })),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (stat === null) {
      cachedMtimeMs = -1;
      cachedSize = -1;
      cachedTable = new Map();
      return cachedTable;
    }
    if (stat.mtimeMs === cachedMtimeMs && stat.size === cachedSize) {
      return cachedTable;
    }
    const raw = yield* fs
      .readFileString(ratesCachePath)
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (raw === null) {
      return cachedTable;
    }
    const parsedJson = yield* decodeUnknownJson(raw).pipe(
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (parsedJson !== null) {
      const doc =
        typeof parsedJson === "object" && "document" in parsedJson
          ? (parsedJson as { readonly document: unknown }).document
          : parsedJson;
      cachedMtimeMs = stat.mtimeMs;
      cachedSize = stat.size;
      cachedTable = parseRateTable(doc);
    }
    return cachedTable;
  });

  return {
    read: (overrides) =>
      Effect.map(readRateTable, (rateTable) => ({
        rateTable,
        priceOverrides:
          overrides && Object.keys(overrides).length > 0
            ? createOverrideRateTable(overrides)
            : undefined,
      })),
  };
}
