import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CT_BACKGROUND_THREAD_TAG } from "@t3tools/contracts/ctBackgroundThread";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadTag } from "@t3tools/contracts/threadTags";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for thread.create tag test"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "ct-background-create" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
    },
  ),
);

it.layer(layerTest)("thread.create initial tags", (it) => {
  it.effect(
    "persists deduplicated initial tags atomically on the created thread projection and shell",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:ct-background-atomic");
        const extraTag = ThreadTag.make("ct:custom");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-ct-background-atomic"),
          threadId,
          projectId: ProjectId.make("project:ct-background-atomic"),
          title: "[Brain] 2026-12-22",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          tags: [CT_BACKGROUND_THREAD_TAG, extraTag, CT_BACKGROUND_THREAD_TAG],
          createdBy: "user",
          creationSource: "web",
        });

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.tags, [CT_BACKGROUND_THREAD_TAG, extraTag]);

        const shell = yield* projections.getThreadShell(threadId);
        assert.deepEqual(shell?.tags, [CT_BACKGROUND_THREAD_TAG, extraTag]);
      }),
  );
});
