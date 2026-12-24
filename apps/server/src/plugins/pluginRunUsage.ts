/**
 * Local-only run token usage aggregation and cached-rate pricing for plugin host callbacks.
 * Reads only local SQLite projection records and disk cache; never makes outbound network calls.
 */
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";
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
}

export interface LogicalRunChain {
  readonly logicalRunId: string;
  readonly finalRun: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly chainIds: ReadonlySet<string>;
}

/**
 * Resolves the full restart-continuation chain containing `anchorRun` by walking
 * backward to the root run (`logicalRunId`) and forward through all continuations.
 */
export function resolveLogicalRunChain(
  runs: ReadonlyArray<OrchestrationV2Run>,
  anchorRun: OrchestrationV2Run,
): LogicalRunChain {
  const byId = new Map<string, OrchestrationV2Run>();
  for (const run of runs) {
    byId.set(run.id, run);
  }

  // 1. Walk backward to the root run (guarding against cycles).
  const visitedBack = new Set<string>([anchorRun.id]);
  let root = anchorRun;
  for (let hops = 0; hops < runs.length; hops += 1) {
    const parentId = root.restartContinuationOfRunId;
    if (!parentId || visitedBack.has(parentId)) break;
    const parent = byId.get(parentId);
    if (!parent) break;
    visitedBack.add(parent.id);
    root = parent;
  }

  // 2. Walk forward from root through all restart continuations (BFS handles any branching safely).
  const chainIds = new Set<string>([root.id]);
  const ordered: OrchestrationV2Run[] = [root];
  const queue: OrchestrationV2Run[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = runs
      .filter(
        (candidate) =>
          candidate.restartContinuationOfRunId === current.id && !chainIds.has(candidate.id),
      )
      .toSorted((left, right) => left.ordinal - right.ordinal);
    for (const child of children) {
      chainIds.add(child.id);
      ordered.push(child);
      queue.push(child);
    }
  }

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

export interface AggregateRunTokenUsageInput {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly anchorRun: OrchestrationV2Run;
  readonly isTerminal: boolean;
  readonly rateTable: RateTable;
  readonly priceOverrides?: RateTable | undefined;
}

/**
 * Aggregates deduplicated per-turn `turnTokenUsage` across a logical run chain using local rates.
 * Subtracts cached/cache-creation tokens before billing uncached input and keeps unpriced cost as `null`.
 */
export function aggregateRunTokenUsage(input: AggregateRunTokenUsageInput): PluginHostTokenUsage {
  const chain = resolveLogicalRunChain(input.runs, input.anchorRun);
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

  // Deduplicate provider turns by stable `turn.id`.
  const seenTurnIds = new Set<string>();
  const matchedTurns: OrchestrationV2ProviderTurn[] = [];
  for (const turn of input.providerTurns) {
    if (turn.runAttemptId === null || !attemptsById.has(turn.runAttemptId)) continue;
    if (seenTurnIds.has(turn.id)) continue;
    seenTurnIds.add(turn.id);
    matchedTurns.push(turn);
  }

  let totalInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  let totalCacheCreation = 0;
  let totalReasoning = 0;
  let hasCachedField = false;
  let hasCacheCreationField = false;
  let hasReasoningField = false;
  let hasSubagents = false;
  let otherInput = 0;
  let otherOutput = 0;
  let hasOtherUsage = false;

  let usableTurns = 0;
  let anyPartialTurn = false;
  let anyUnavailableTurn = false;

  const modelSet = new Set<string>();
  let providerId: string | null = chain.finalRun.providerInstanceId ?? null;

  let totalCostUsd = 0;
  let allTurnsPriced = true;
  let anyTurnPriced = false;

  for (const turn of matchedTurns) {
    const attempt = turn.runAttemptId !== null ? attemptsById.get(turn.runAttemptId) : undefined;
    const run = attempt ? runById.get(attempt.runId) : undefined;
    if (!providerId && attempt?.providerInstanceId) {
      providerId = attempt.providerInstanceId;
    }

    const usage = turn.turnTokenUsage;
    if (!usage) {
      anyUnavailableTurn = true;
      continue;
    }

    if (usage.usageStatus === "unavailable") {
      anyUnavailableTurn = true;
      continue;
    }
    if (usage.usageStatus === "partial") {
      anyPartialTurn = true;
    }

    usableTurns += 1;

    const inputTokens = nonNegativeInt(usage.inputTokens);
    const outputTokens = nonNegativeInt(usage.outputTokens);
    const cachedInputTokens = nonNegativeInt(usage.cachedInputTokens);
    const cacheCreationTokens = nonNegativeInt(usage.cacheCreationTokens);
    const reasoningTokens = nonNegativeInt(usage.reasoningTokens);

    totalInput += inputTokens;
    totalOutput += outputTokens;
    if (usage.cachedInputTokens !== undefined) {
      totalCached += cachedInputTokens;
      hasCachedField = true;
    }
    if (usage.cacheCreationTokens !== undefined) {
      totalCacheCreation += cacheCreationTokens;
      hasCacheCreationField = true;
    }
    if (usage.reasoningTokens !== undefined) {
      totalReasoning += reasoningTokens;
      hasReasoningField = true;
    }

    if (usage.hasSubagents) {
      hasSubagents = true;
    }

    // Strict numeric allowlist for `otherUsage` (never persist raw objects).
    if (usage.otherUsage) {
      const oi = nonNegativeInt(usage.otherUsage.inputTokens);
      const oo = nonNegativeInt(usage.otherUsage.outputTokens);
      if (oi > 0 || oo > 0) {
        otherInput += oi;
        otherOutput += oo;
        hasOtherUsage = true;
        // `otherUsage` does not carry its own model attribution, so total cost cannot be fully priced.
        allTurnsPriced = false;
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
    } else if (
      typeof run?.modelSelection?.model === "string" &&
      run.modelSelection.model.trim().length > 0
    ) {
      const trimmed = run.modelSelection.model.trim();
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
          input.rateTable,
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
          input.priceOverrides,
        );
        if (priced.costSource === "unpriced") {
          allTurnsPriced = false;
        } else {
          totalCostUsd += priced.costUsd;
          anyTurnPriced = true;
        }
      } else {
        // Multi-model turn without per-model split cannot be priced accurately.
        allTurnsPriced = false;
      }
    }
  }

  // Fallback model attribution from the final run when no turn reported a model yet.
  if (modelSet.size === 0 && typeof chain.finalRun.modelSelection?.model === "string") {
    const trimmed = chain.finalRun.modelSelection.model.trim();
    if (trimmed.length > 0) modelSet.add(trimmed);
  }

  let status: PluginHostTokenUsageStatus;
  if (!input.isTerminal) {
    status = usableTurns > 0 ? "partial" : "unavailable";
  } else if (usableTurns === 0) {
    status = "unavailable";
  } else if (anyPartialTurn || anyUnavailableTurn || hasSubagents) {
    status = "partial";
  } else {
    status = "complete";
  }

  const totalTokens = totalInput + totalOutput;
  const pricingSource: PluginHostTokenPricingSource =
    usableTurns === 0
      ? "unpriced"
      : totalTokens === 0
        ? "rate_table_estimated"
        : allTurnsPriced && anyTurnPriced
          ? "rate_table_estimated"
          : "unpriced";
  const costUsd = pricingSource === "unpriced" ? null : Number(totalCostUsd.toFixed(8));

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
            inputTokens: otherInput,
            outputTokens: otherOutput,
          },
        }
      : {}),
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
