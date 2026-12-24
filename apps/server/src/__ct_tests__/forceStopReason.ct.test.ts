import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("forceStopReason test does not execute provider turns"),
});

const makeLayer = () => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest();
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "force-stop-reason-test" },
    ProviderAdapterRegistry.layerFromAdapters([makeStubAdapter(codexInstanceId)]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerMgmt = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerReceipts, layerSettings)),
  );
  return Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
};

it.effect("forceStopThread records caller-supplied reason instead of hardcoded user reason", () => {
  const projectId = ProjectId.make("project:ct:force-stop-reason");
  const threadId = ThreadId.make("thread:ct:force-stop-reason");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("ct:force-stop-reason:create"),
      threadId,
      projectId,
      title: "Force stop custom reason",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("ct:force-stop-reason:run"),
      threadId,
      messageId: MessageId.make("ct:force-stop-reason:msg"),
      text: "Run deep analysis",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    yield* threads.forceStopThread({
      threadId,
      reason: "Deep analysis idle timeout (600s)",
    });

    const projection = yield* orchestrator.getThreadProjection(threadId);
    expect(projection.runs[0]?.status).toBe("interrupted");
    const interruptItem = projection.turnItems.find(
      (item) => item.type === "run_interrupt_request",
    );
    expect(interruptItem?.type === "run_interrupt_request" ? interruptItem.message : null).toBe(
      "Deep analysis idle timeout (600s)",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("forceStopThread falls back to 'Force stopped by user' when reason is omitted", () => {
  const projectId = ProjectId.make("project:ct:force-stop-default-reason");
  const threadId = ThreadId.make("thread:ct:force-stop-default-reason");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("ct:force-stop-default:create"),
      threadId,
      projectId,
      title: "Force stop default reason",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("ct:force-stop-default:run"),
      threadId,
      messageId: MessageId.make("ct:force-stop-default:msg"),
      text: "Run something",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    yield* threads.forceStopThread({ threadId });

    const projection = yield* orchestrator.getThreadProjection(threadId);
    expect(projection.runs[0]?.status).toBe("interrupted");
    const interruptItem = projection.turnItems.find(
      (item) => item.type === "run_interrupt_request",
    );
    expect(interruptItem?.type === "run_interrupt_request" ? interruptItem.message : null).toBe(
      "Force stopped by user",
    );
  }).pipe(Effect.provide(layer));
});
