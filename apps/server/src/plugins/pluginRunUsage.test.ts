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
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import { createOverrideRateTable, parseRateTable } from "../usage/usagePricing.ts";
import {
  aggregateRunTokenUsage,
  resolveLogicalRunChain,
  type ChildThreadUsageRecords,
} from "./pluginRunUsage.ts";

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

  it("chains delegatedCompletion wake runs and aggregates only matching delegatedTaskId child turns without cross-turn pollution", () => {
    const run1 = makeRun("run-1", 1, {
      userMessageId: MessageId.make("msg-user-1"),
    });
    const run2 = makeRun("run-2", 2, {
      userMessageId: MessageId.make("msg-wake-1"),
    });
    const messages = [
      {
        id: MessageId.make("msg-wake-1"),
        threadId: ThreadId.make("thread-1"),
        runId: RunId.make("run-2"),
        nodeId: null,
        role: "user",
        text: "Subagent finished",
        attachments: [],
        streaming: false,
        createdAt: NOW,
        updatedAt: NOW,
        delegatedCompletion: {
          parentRunId: RunId.make("run-1"),
          generation: 1,
          taskIds: [NodeId.make("task-1")],
        },
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ConversationMessage>;

    const chainFromWake = resolveLogicalRunChain([run1, run2], run2, messages);
    const chainFromRoot = resolveLogicalRunChain([run1, run2], run1, messages);
    expect(chainFromWake.logicalRunId).toBe("run-1");
    expect(chainFromRoot.logicalRunId).toBe("run-1");
    expect([...chainFromWake.chainIds]).toEqual(["run-1", "run-2"]);
    expect([...chainFromRoot.chainIds]).toEqual(["run-1", "run-2"]);

    const att1 = makeAttempt("att-1", "run-1");
    const att2 = makeAttempt("att-2", "run-2");
    const turn1 = makeTurn("turn-1", "att-1", 1, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 10_000,
      cachedInputTokens: 4_000,
      outputTokens: 1_000,
      hasSubagents: false,
      models: ["gpt-5-mini"],
    });
    const turn2 = makeTurn("turn-2", "att-2", 2, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 12_000,
      cachedInputTokens: 10_000,
      outputTokens: 500,
      hasSubagents: false,
      models: ["gpt-5-mini"],
    });

    const childThreadId = ThreadId.make("thread-child-1");
    const subagent = {
      id: NodeId.make("task-1"),
      threadId: ThreadId.make("thread-1"),
      runId: RunId.make("run-1"),
      parentNodeId: NodeId.make("node-1"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: ProviderThreadId.make("pt-child"),
      childThreadId,
      nativeTaskRef: null,
      prompt: "search",
      title: "Search",
      model: "gpt-5-mini",
      status: "completed",
    } as unknown as OrchestrationV2Subagent;

    const childRunMatch = makeRun("child-run-1", 1, {
      threadId: childThreadId,
      delegatedTaskId: NodeId.make("task-1"),
    });
    const childRunUnrelated = makeRun("child-run-2", 2, {
      threadId: childThreadId,
      delegatedTaskId: NodeId.make("task-other"),
    });
    const childAtt1 = makeAttempt("child-att-1", "child-run-1");
    const childAtt2 = makeAttempt("child-att-2", "child-run-2");
    const childTurn1 = makeTurn("child-turn-1", "child-att-1", 1, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 30_000,
      cachedInputTokens: 5_000,
      outputTokens: 2_000,
      hasSubagents: false,
      models: ["gpt-5-mini"],
    });
    const childTurnUnrelated = makeTurn("child-turn-2", "child-att-2", 2, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 99_000,
      outputTokens: 9_000,
      hasSubagents: false,
      models: ["gpt-5-mini"],
    });

    const aggregated = aggregateRunTokenUsage({
      runs: [run1, run2],
      attempts: [att1, att2],
      providerTurns: [turn1, turn2],
      messages,
      subagents: [subagent],
      childThreads: new Map([
        [
          childThreadId,
          {
            runs: [childRunMatch, childRunUnrelated],
            attempts: [childAtt1, childAtt2],
            providerTurns: [childTurn1, childTurnUnrelated],
          },
        ],
      ]),
      anchorRun: run2,
      isTerminal: true,
      rateTable: new Map(),
    });

    expect(aggregated.logicalRunId).toBe("run-1");
    expect(aggregated.status).toBe("complete");
    expect(aggregated.hasSubagents).toBe(true);
    // Top-level = main (22k in, 1.5k out) + matched child (30k in, 2k out); unrelated child run excluded.
    expect(aggregated.inputTokens).toBe(52_000);
    expect(aggregated.outputTokens).toBe(3_500);
    expect(aggregated.cachedInputTokens).toBe(19_000);
    expect(aggregated.totalTokens).toBe(55_500);
    expect(aggregated.mainAgentUsage).toEqual({
      inputTokens: 22_000,
      outputTokens: 1_500,
      cachedInputTokens: 14_000,
      totalTokens: 23_500,
      providerTurnCount: 2,
    });
    expect(aggregated.subagentUsage).toEqual({
      inputTokens: 30_000,
      outputTokens: 2_000,
      cachedInputTokens: 5_000,
      totalTokens: 32_000,
      threadCount: 1,
      providerTurnCount: 1,
    });
  });

  it("includes otherUsage in top-level totals while isolating mainAgentUsage and avoiding double-counting provider_native child turns", () => {
    const run = makeRun("run-1", 1);
    const att = makeAttempt("att-1", "run-1");
    const turnWithOther = makeTurn("turn-1", "att-1", 1, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 8_000,
      outputTokens: 1_000,
      hasSubagents: true,
      otherUsage: { inputTokens: 3_000, outputTokens: 500 },
      models: ["gpt-5-mini"],
    });
    const nativeChildId = ThreadId.make("thread-native-child");
    const nativeSubagent = {
      id: NodeId.make("native-1"),
      threadId: ThreadId.make("thread-1"),
      runId: RunId.make("run-1"),
      parentNodeId: NodeId.make("node-1"),
      origin: "provider_native",
      createdBy: "agent",
      driver: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: ProviderThreadId.make("pt-native"),
      childThreadId: nativeChildId,
      nativeTaskRef: null,
      prompt: "sub",
      title: "Sub",
      model: "claude-sonnet",
      status: "completed",
    } as unknown as OrchestrationV2Subagent;

    const nativeTurn = {
      ...makeTurn("native-turn-1", "unused", 1, {
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 3_000,
        outputTokens: 500,
        hasSubagents: false,
      }),
      runAttemptId: null,
    } as OrchestrationV2ProviderTurn;

    const claudeResult = aggregateRunTokenUsage({
      runs: [run],
      attempts: [att],
      providerTurns: [turnWithOther],
      subagents: [nativeSubagent],
      childThreads: new Map([
        [nativeChildId, { runs: [], attempts: [], providerTurns: [nativeTurn] }],
      ]),
      anchorRun: run,
      isTerminal: true,
      rateTable: createOverrideRateTable({
        "gpt-5-mini": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
      }),
    });

    // otherUsage folded once into top-level; native child turn NOT double-counted; costUsd is null.
    expect(claudeResult.inputTokens).toBe(11_000);
    expect(claudeResult.outputTokens).toBe(1_500);
    expect(claudeResult.totalTokens).toBe(12_500);
    expect(claudeResult.mainAgentUsage?.inputTokens).toBe(8_000);
    expect(claudeResult.subagentUsage).toBeUndefined();
    expect(claudeResult.otherUsage).toEqual({ inputTokens: 3_000, outputTokens: 500 });
    expect(claudeResult.costUsd).toBeNull();
    expect(claudeResult.pricingSource).toBe("unpriced");

    // Codex-style provider_native (no otherUsage on parent): counts null-attempt child turn.
    const codexTurn = makeTurn("turn-codex", "att-1", 1, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 8_000,
      outputTokens: 1_000,
      hasSubagents: true,
      models: ["gpt-5-mini"],
    });
    const codexResult = aggregateRunTokenUsage({
      runs: [run],
      attempts: [att],
      providerTurns: [codexTurn],
      subagents: [nativeSubagent],
      childThreads: new Map([
        [nativeChildId, { runs: [], attempts: [], providerTurns: [nativeTurn] }],
      ]),
      anchorRun: run,
      isTerminal: true,
      rateTable: new Map(),
    });
    expect(codexResult.status).toBe("complete");
    expect(codexResult.inputTokens).toBe(11_000);
    expect(codexResult.outputTokens).toBe(1_500);
    expect(codexResult.totalTokens).toBe(12_500);
    expect(codexResult.mainAgentUsage?.inputTokens).toBe(8_000);
    expect(codexResult.subagentUsage?.inputTokens).toBe(3_000);
    expect(codexResult.subagentUsage?.threadCount).toBe(1);
  });

  it("does not double-count nested provider_native turns on a second sibling app_owned child with otherUsage and marks pending completionDelivery as partial", () => {
    const run = makeRun("run-1", 1);
    const att = makeAttempt("att-1", "run-1");
    const mainTurn = makeTurn("turn-main", "att-1", 1, {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: 5_000,
      outputTokens: 500,
      hasSubagents: false,
      models: ["gpt-5-mini"],
    });

    const child1Id = ThreadId.make("child-1");
    const child2Id = ThreadId.make("child-2");
    const grand1Id = ThreadId.make("grand-1");
    const grand2Id = ThreadId.make("grand-2");

    const makeAppSub = (id: string, childThreadId: ThreadId, pendingDelivery = false) =>
      ({
        id: NodeId.make(id),
        threadId: ThreadId.make("thread-1"),
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-1"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerThreadId: ProviderThreadId.make(`pt-${id}`),
        childThreadId,
        nativeTaskRef: null,
        prompt: "work",
        title: id,
        model: "claude-sonnet",
        status: "completed",
        ...(pendingDelivery ? { completionDelivery: { state: "pending", generation: 1 } } : {}),
      }) as unknown as OrchestrationV2Subagent;

    const makeNativeGrand = (
      id: string,
      parentTid: ThreadId,
      parentRid: string,
      grandTid: ThreadId,
    ) =>
      ({
        id: NodeId.make(id),
        threadId: parentTid,
        runId: RunId.make(parentRid),
        parentNodeId: NodeId.make("node-1"),
        origin: "provider_native",
        createdBy: "agent",
        driver: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerThreadId: ProviderThreadId.make(`pt-${id}`),
        childThreadId: grandTid,
        nativeTaskRef: null,
        prompt: "sub",
        title: id,
        model: "claude-sonnet",
        status: "completed",
      }) as unknown as OrchestrationV2Subagent;

    const makeChildRecords = (
      childTid: ThreadId,
      taskId: string,
      grandTid: ThreadId,
      otherIn: number,
    ) => {
      const crId = `run-${taskId}`;
      const caId = `att-${taskId}`;
      return {
        runs: [makeRun(crId, 1, { threadId: childTid, delegatedTaskId: NodeId.make(taskId) })],
        attempts: [makeAttempt(caId, crId)],
        providerTurns: [
          makeTurn(`turn-${taskId}`, caId, 1, {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 2_000,
            outputTokens: 200,
            hasSubagents: true,
            otherUsage: { inputTokens: otherIn, outputTokens: 100 },
          }),
        ],
        subagents: [makeNativeGrand(`grand-${taskId}`, childTid, crId, grandTid)],
      };
    };

    const makeGrandTurn = (id: string, inputTokens: number) =>
      ({
        ...makeTurn(id, "unused", 1, {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens,
          outputTokens: 100,
          hasSubagents: false,
        }),
        runAttemptId: null,
      }) as OrchestrationV2ProviderTurn;

    const childThreads = new Map<string, ChildThreadUsageRecords>([
      [child1Id, makeChildRecords(child1Id, "task-1", grand1Id, 1_000)],
      [child2Id, makeChildRecords(child2Id, "task-2", grand2Id, 4_000)],
      [grand1Id, { runs: [], attempts: [], providerTurns: [makeGrandTurn("gt-1", 1_000)] }],
      [grand2Id, { runs: [], attempts: [], providerTurns: [makeGrandTurn("gt-2", 4_000)] }],
    ]);

    const res = aggregateRunTokenUsage({
      runs: [run],
      attempts: [att],
      providerTurns: [mainTurn],
      subagents: [makeAppSub("task-1", child1Id), makeAppSub("task-2", child2Id, true)],
      childThreads,
      anchorRun: run,
      isTerminal: true,
      rateTable: new Map(),
    });

    // Main (5k) + child1 (2k + 1k other) + child2 (2k + 4k other) = 14k in; neither grand native turn double-counted!
    expect(res.inputTokens).toBe(14_000);
    expect(res.outputTokens).toBe(1_100);
    expect(res.totalTokens).toBe(15_100);
    // task-2 has pending completionDelivery => must stay partial so parent wake run isn't missed.
    expect(res.status).toBe("partial");
  });
});
