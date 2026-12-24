import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CT_BACKGROUND_THREAD_TAG } from "@t3tools/contracts/ctBackgroundThread";
import type {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "../state/archivedThreads.ts";
import { ctBackgroundThreadKeys } from "../state/ctBackgroundThreads.ts";
import { threadKey } from "../state/entities.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import type { EnvironmentShellState } from "../state/shell.ts";
import { createEnvironmentThreadShellAtoms } from "../state/threadShell.ts";

const envId = EnvironmentId.make("environment-ct-bg");
const remoteEnvId = EnvironmentId.make("environment-ct-bg-remote");

function makeHarness(environmentIds: ReadonlyArray<EnvironmentId> = [envId]) {
  const connectionPhaseAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase>("connected"),
  );
  const snapshotAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(v2ShellSnapshot),
  );
  const shellStateAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<Pick<EnvironmentShellState, "status" | "removedAt">>({
      status: "live",
      removedAt: new Map(),
    }),
  );
  const familyAtom = Atom.family((_key: string) =>
    Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(AsyncResult.initial()),
  );
  const threadFamilyAtom = (familyEnvId: EnvironmentId, threadId: ThreadId) =>
    familyAtom(JSON.stringify([familyEnvId, threadId]));
  const threadGroupsEnabledAtom = Atom.family((_id: EnvironmentId) => Atom.make(true));
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map(
      environmentIds.map((id) => [
        id,
        {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  return {
    registry: AtomRegistry.make(),
    snapshotAtom,
    threads: createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom,
      connectionPhaseAtom,
      shellStateAtom,
      threadFamilyAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
      threadGroupsEnabledAtom,
    }),
  };
}

describe("ctBackgroundThreads", () => {
  it("hides ct:background threads and their subagent/delegated children without affecting unrelated unloaded-parent threads", () => {
    const bgParentId = ThreadId.make("thread-bg-parent");
    const bgSubagentId = ThreadId.make("thread-bg-subagent");
    const bgDelegatedId = ThreadId.make("thread-bg-delegated");
    const normalOrphanChildId = ThreadId.make("thread-normal-orphan");
    const normalId = ThreadId.make("thread-normal");

    const keys = ctBackgroundThreadKeys([
      {
        environmentId: envId,
        threads: [
          { ...v2ThreadShell, id: bgParentId, tags: [CT_BACKGROUND_THREAD_TAG] },
          {
            ...v2ThreadShell,
            id: bgSubagentId,
            lineage: {
              parentThreadId: bgParentId,
              relationshipToParent: "subagent",
              rootThreadId: bgParentId,
            },
          },
          {
            ...v2ThreadShell,
            id: normalOrphanChildId,
            lineage: {
              parentThreadId: ThreadId.make("thread-unloaded-normal-parent"),
              relationshipToParent: "subagent",
              rootThreadId: ThreadId.make("thread-unloaded-normal-parent"),
            },
          },
          { ...v2ThreadShell, id: normalId },
        ],
      },
      {
        environmentId: remoteEnvId,
        threads: [
          {
            ...v2ThreadShell,
            id: bgDelegatedId,
            delegatedFrom: {
              environmentId: envId,
              threadId: bgParentId,
              title: "[Brain] 2026-12-22",
            },
          },
        ],
      },
    ]);

    expect([...keys].toSorted()).toEqual(
      [
        threadKey({ environmentId: envId, threadId: bgParentId }),
        threadKey({ environmentId: envId, threadId: bgSubagentId }),
        threadKey({ environmentId: remoteEnvId, threadId: bgDelegatedId }),
      ].toSorted(),
    );
    expect(keys.has(threadKey({ environmentId: envId, threadId: normalOrphanChildId }))).toBe(
      false,
    );
    expect(keys.has(threadKey({ environmentId: envId, threadId: normalId }))).toBe(false);
  });

  it("excludes background threads from sidebar, navigation, and group pickers while keeping direct thread reads and privacy filter atoms untouched", () => {
    const { registry, snapshotAtom, threads } = makeHarness([envId]);
    const normalId = ThreadId.make("thread-visible");
    const bgId = ThreadId.make("thread-brain-bg");
    const bgGroup = { id: "ct-group-personal", name: "Personal" };
    const normalGroup = { id: "ct-group-work", name: "Work" };

    const normalThread: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: normalId,
      title: "User conversation",
      group: normalGroup,
    };
    const bgThread: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: bgId,
      title: "[Brain] 2026-12-22",
      group: bgGroup,
      tags: [CT_BACKGROUND_THREAD_TAG],
    };

    registry.set(snapshotAtom(envId), {
      ...v2ShellSnapshot,
      threads: [normalThread, bgThread],
    });

    // Hidden from sidebar, navigation, and group pickers
    expect(registry.get(threads.visibleThreadShellsAtom).map((t) => t.id)).toEqual([normalId]);
    expect(registry.get(threads.quietThreadShellsAtom).map((t) => t.id)).toEqual([normalId]);
    expect(registry.get(threads.liveNavigationThreadShellsAtom).map((t) => t.id)).toEqual([
      normalId,
    ]);
    expect(registry.get(threads.listedThreadGroupsAtom).map((g) => g.id)).toEqual([normalGroup.id]);
    expect(registry.get(threads.backgroundThreadKeysAtom)).toEqual(
      new Set([threadKey({ environmentId: envId, threadId: bgId })]),
    );

    // Direct reads still work (for debugging links), and user privacy tag filter remains off
    expect(
      registry.get(threads.threadShellAtom({ environmentId: envId, threadId: bgId }))?.id,
    ).toBe(bgId);
    expect(registry.get(threads.hiddenThreadKeysAtom).size).toBe(0);
    expect(registry.get(threads.anyEnvironmentHidingAtom)).toBe(false);
  });

  it("hides archived background threads and archived children of live background parents from archive snapshots", () => {
    const registry = AtomRegistry.make();
    const liveBgId = ThreadId.make("thread-live-bg");
    const archivedBgId = ThreadId.make("thread-archived-bg");
    const archivedBgChildId = ThreadId.make("thread-archived-bg-child");
    const archivedNormalId = ThreadId.make("thread-archived-normal");
    const archivedAt = DateTime.makeUnsafe(v2Now);

    const archivedSnapshot: OrchestrationV2ArchivedShellSnapshot = {
      ...v2ShellSnapshot,
      threads: [
        { ...v2ThreadShell, id: archivedBgId, archivedAt, tags: [CT_BACKGROUND_THREAD_TAG] },
        {
          ...v2ThreadShell,
          id: archivedBgChildId,
          archivedAt,
          lineage: {
            parentThreadId: liveBgId,
            relationshipToParent: "subagent",
            rootThreadId: liveBgId,
          },
        },
        { ...v2ThreadShell, id: archivedNormalId, archivedAt },
      ],
    };

    const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
      getSnapshotAtom: () => Atom.make(AsyncResult.success(archivedSnapshot)),
      hiddenThreadTagsAtom: () => Atom.make(null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      backgroundThreadKeysAtom: Atom.make(
        (): ReadonlySet<string> =>
          new Set([threadKey({ environmentId: envId, threadId: liveBgId })]),
      ),
      liveThreadRefsAtom: Atom.make(() => [{ environmentId: envId, threadId: liveBgId }]),
      anyEnvironmentHidingAtom: Atom.make(false),
      labelPrefix: "test:ct-bg-archived",
    });

    const state = registry.get(snapshotsAtom(makeArchivedThreadsEnvironmentKey([envId])));
    expect(state.snapshots[0]?.snapshot.threads.map((t) => t.id)).toEqual([archivedNormalId]);
  });
});
