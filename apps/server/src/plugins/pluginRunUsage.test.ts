import { describe, expect, it } from "vite-plus/test";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import { createOverrideRateTable, parseRateTable } from "../usage/usagePricing.ts";
import { aggregateRunTokenUsage, resolveLogicalRunChain } from "./pluginRunUsage.ts";

const NOW = DateTime.makeUnsafe("2026-12-22T05:00:00.000Z");

function makeRun(
  id: string,
  ordinal: number,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(id),
    threadId: ThreadId.make("thread-1"),
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-mini",
    },
    providerThreadId: ProviderThreadId.make("pt-1"),
    userMessageId: MessageId.make("msg-1"),
    rootNodeId: NodeId.make("node-1"),
    activeAttemptId: null,
    status: "completed",
    requestedAt: NOW,
    startedAt: NOW,
    completedAt: NOW,
    checkpointId: null,
    contextHandoffId: null,
    ...extra,
  };
}

function makeAttempt(id: string, runId: string, attemptOrdinal = 1): OrchestrationV2RunAttempt {
  return {
    id: RunAttemptId.make(id),
    runId: RunId.make(runId),
    attemptOrdinal,
    rootNodeId: NodeId.make("node-1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: null,
    reason: "initial",
    status: "completed",
    startedAt: NOW,
    completedAt: NOW,
  };
}

function makeTurn(
  id: string,
  attemptId: string,
  ordinal: number,
  usage?: OrchestrationV2ProviderTurn["turnTokenUsage"],
  model?: string,
): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(id),
    providerThreadId: ProviderThreadId.make("pt-1"),
    nodeId: NodeId.make("node-1"),
    runAttemptId: RunAttemptId.make(attemptId),
    nativeTurnRef: null,
    ordinal,
    status: "completed",
    startedAt: NOW,
    completedAt: NOW,
    ...(usage ? { turnTokenUsage: usage } : {}),
    ...(model ? { model } : {}),
  };
}

describe("pluginRunUsage", () => {
  it("walks backward to root logicalRunId and forward across restart continuations", () => {
    const runA = makeRun("run-a", 1);
    const runB = makeRun("run-b", 2, { restartContinuationOfRunId: RunId.make("run-a") });
    const runC = makeRun("run-c", 3, { restartContinuationOfRunId: RunId.make("run-b") });
    const unrelated = makeRun("run-x", 4);

    // Anchoring at the final run C still recovers A -> B -> C with logicalRunId = run-a.
    const chain = resolveLogicalRunChain([runA, runB, runC, unrelated], runC);
    expect(chain.logicalRunId).toBe("run-a");
    expect(chain.finalRun.id).toBe("run-c");
    expect([...chain.chainIds]).toEqual(["run-a", "run-b", "run-c"]);
  });

  it("deduplicates turns, subtracts cached/cacheCreation from uncachedInputTokens, and prices via local rate table", () => {
    const runA = makeRun("run-a", 1);
    const runB = makeRun("run-b", 2, { restartContinuationOfRunId: RunId.make("run-a") });
    const attA = makeAttempt("att-a", "run-a", 1);
    const attB = makeAttempt("att-b", "run-b", 1);

    const turnA = makeTurn("turn-a", "att-a", 1, {
      usageScope: "main_agent",
      usageStatus: "complete",
      // 10_000 total input = 2_000 uncached + 6_000 cached + 2_000 cacheCreation
      inputTokens: 10_000,
      cachedInputTokens: 6_000,
      cacheCreationTokens: 2_000,
      // 1_000 total output (includes 400 reasoning)
      outputTokens: 1_000,
      reasoningTokens: 400,
      hasSubagents: false,
      models: ["gpt-5-mini"],
    });
    const turnB = makeTurn("turn-b", "att-b", 2, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 5_000,
      cachedInputTokens: 0,
      outputTokens: 500,
      hasSubagents: false,
      models: ["gpt-5-mini"],
    });

    const rateTable = parseRateTable({
      "gpt-5-mini": {
        input_cost_per_token: 1 / 1_000_000, // $1 / 1M uncached input
        cache_read_input_token_cost: 0.1 / 1_000_000, // $0.1 / 1M cache read
        cache_creation_input_token_cost: 1.25 / 1_000_000, // $1.25 / 1M cache write
        output_cost_per_token: 4 / 1_000_000, // $4 / 1M output
      },
    });

    // Include duplicate turnA intentionally to verify deduplication by turn.id.
    const result = aggregateRunTokenUsage({
      runs: [runA, runB],
      attempts: [attA, attB],
      providerTurns: [turnA, turnA, turnB],
      anchorRun: runB,
      isTerminal: true,
      rateTable,
    });

    expect(result.logicalRunId).toBe("run-a");
    expect(result.status).toBe("complete");
    expect(result.providerTurnCount).toBe(2);
    expect(result.inputTokens).toBe(15_000);
    expect(result.outputTokens).toBe(1_500);
    expect(result.cachedInputTokens).toBe(6_000);
    expect(result.cacheCreationTokens).toBe(2_000);
    expect(result.reasoningTokens).toBe(400);
    expect(result.totalTokens).toBe(16_500);
    expect(result.pricingSource).toBe("rate_table_estimated");

    // Expected cost:
    // turnA: uncached 2_000 * 1e-6 (0.002) + cached 6_000 * 0.1e-6 (0.0006) + write 2_000 * 1.25e-6 (0.0025) + out 1_000 * 4e-6 (0.004) = 0.0091
    // turnB: uncached 5_000 * 1e-6 (0.005) + out 500 * 4e-6 (0.002) = 0.007
    // total = 0.0161
    expect(result.costUsd).toBeCloseTo(0.0161, 6);
  });

  it("keeps costUsd as null (never 0) when model is unpriced or multi-model without split", () => {
    const run = makeRun("run-1", 1);
    const att = makeAttempt("att-1", "run-1");

    const unpricedTurn = makeTurn("turn-1", "att-1", 1, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 4_000,
      outputTokens: 1_000,
      hasSubagents: false,
      models: ["unknown-model-xyz"],
    });

    const unpricedResult = aggregateRunTokenUsage({
      runs: [run],
      attempts: [att],
      providerTurns: [unpricedTurn],
      anchorRun: run,
      isTerminal: true,
      rateTable: new Map(),
    });
    expect(unpricedResult.status).toBe("complete");
    expect(unpricedResult.pricingSource).toBe("unpriced");
    expect(unpricedResult.costUsd).toBeNull();

    const multiModelTurn = makeTurn("turn-2", "att-1", 2, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 4_000,
      outputTokens: 1_000,
      hasSubagents: false,
      models: ["gpt-5-mini", "gpt-5"],
    });
    const overrides = createOverrideRateTable({
      "gpt-5-mini": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
      "gpt-5": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 15 },
    });
    const multiResult = aggregateRunTokenUsage({
      runs: [run],
      attempts: [att],
      providerTurns: [multiModelTurn],
      anchorRun: run,
      isTerminal: true,
      rateTable: new Map(),
      priceOverrides: overrides,
    });
    expect(multiResult.pricingSource).toBe("unpriced");
    expect(multiResult.costUsd).toBeNull();
  });

  it("marks status as partial for non-terminal timeout snapshots or subagent runs", () => {
    const run = makeRun("run-1", 1, { status: "running" });
    const att = makeAttempt("att-1", "run-1");
    const turn = makeTurn("turn-1", "att-1", 1, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 1_000,
      outputTokens: 200,
      hasSubagents: true,
      models: ["gpt-5-mini"],
    });

    const timeoutSnapshot = aggregateRunTokenUsage({
      runs: [run],
      attempts: [att],
      providerTurns: [turn],
      anchorRun: run,
      isTerminal: false,
      rateTable: new Map(),
    });
    expect(timeoutSnapshot.status).toBe("partial");
    expect(timeoutSnapshot.hasSubagents).toBe(true);

    const terminalWithSubagents = aggregateRunTokenUsage({
      runs: [run],
      attempts: [att],
      providerTurns: [turn],
      anchorRun: run,
      isTerminal: true,
      rateTable: new Map(),
    });
    expect(terminalWithSubagents.status).toBe("partial");
  });
});
