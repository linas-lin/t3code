import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

describe("OrchestratorMcpService provider resolution (CT)", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const serverConfigLayer = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-orchestrator-mcp-ct-",
    }),
    SqlitePersistence.layerMemory,
  ).pipe(Layer.provide(NodeServices.layer));

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapter["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      contextTransfers: [],
      subagents,
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: { id: childThreadId, title: "Child" },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect(
    "delegates locally to another project's existing worktree and rejects foreign paths",
    () =>
      Effect.gen(function* () {
        const targetProjectId = ProjectId.make("project:business-repo");
        const targetWorkspaceRoot = "/work/business-repo";
        const targetWorktreePath = "/work/.t3/worktrees/business-repo/DEMO-123";
        const model = "gpt-5.4";
        const codex: ServerProvider = {
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
          }),
          models: [{ slug: model, name: "GPT-5.4", isCustom: false, capabilities: null }],
        };
        const commands: Array<unknown> = [];
        const preparedRuns: Array<{ threadId: ThreadId; runId: RunId }> = [];
        const childRunId = RunId.make("run:cross-project-child");
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model,
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          serverConfigLayer,
          ServerSettings.layerTest(),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [
                    { event: { type: "subagent.updated", payload: task } },
                    {
                      event: {
                        type: "run.created",
                        threadId: childThreadId,
                        payload: {
                          id: childRunId,
                          workspacePreparation: {
                            type: "existing_worktree",
                            worktreePath: targetWorktreePath,
                          },
                        },
                      },
                    },
                  ],
                } as never;
              }),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            prepareRun: (input) => {
              preparedRuns.push({ threadId: input.threadId, runId: input.runId });
              return Effect.void;
            },
          }),
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            listWorktreePaths: (cwd) =>
              Effect.succeed(
                cwd === targetWorkspaceRoot ? [targetWorkspaceRoot, targetWorktreePath] : [],
              ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([codex]),
          }),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeed(
                id === targetProjectId
                  ? Option.some({
                      id: targetProjectId,
                      title: "business-repo",
                      workspaceRoot: targetWorkspaceRoot,
                    } as never)
                  : Option.none(),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const rejected = yield* service
            .delegateTask(scope, {
              task: "Edit outside project.",
              target: {
                providerInstanceId: codexInstanceId,
                model,
                projectId: targetProjectId,
                worktreePath: "/work/unrelated-repo",
              },
              mode: "async",
              clientRequestId: "cross-project-invalid",
            })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "invalid_request");
          assert.deepEqual(commands, []);

          yield* service.delegateTask(scope, {
            task: "Implement DEMO-123.",
            target: {
              providerInstanceId: codexInstanceId,
              model,
              projectId: targetProjectId,
              worktreePath: targetWorktreePath,
            },
            mode: "async",
            clientRequestId: "cross-project-valid",
          });
          assert.equal(commands.length, 1);
          assert.equal((commands[0] as { projectId?: unknown }).projectId, targetProjectId);
          assert.deepEqual((commands[0] as { workspaceStrategy?: unknown }).workspaceStrategy, {
            type: "existing_worktree",
            worktreePath: targetWorktreePath,
          });
          assert.deepEqual(preparedRuns, [{ threadId: childThreadId, runId: childRunId }]);
        }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "gives a worktree child when delegating cross-project into a non-git multi-repo project",
    () =>
      Effect.gen(function* () {
        const targetProjectId = ProjectId.make("project:multi-repo-target");
        const targetWorkspaceRoot = "/work/multi-repo-target";
        const commands: Array<unknown> = [];
        const childRepoRequests: Array<{
          readonly projectId: ProjectId;
          readonly parentWorktreePath: string | null;
        }> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const notARepository = (cwd: string) =>
          new GitCommandError({
            operation: "GitVcsDriver.resolveCommit",
            command: "git rev-parse --verify HEAD^{commit}",
            cwd,
            detail: "fatal: not a git repository (or any of the parent directories): .git",
          });
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          serverConfigLayer,
          ServerSettings.layerTest(),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: (id) => Effect.succeed(id === targetProjectId),
            childWorktreeRepositories: (req) => {
              childRepoRequests.push(req);
              return Effect.undefined;
            },
          }),
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolveCommit: ({ cwd }) => Effect.fail(notARepository(cwd)),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeed(
                id === targetProjectId
                  ? Option.some({
                      id: targetProjectId,
                      title: "multi-repo-target",
                      workspaceRoot: targetWorkspaceRoot,
                    } as never)
                  : Option.none(),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.delegateTask(scope, {
            task: "Work across target multi-repo workspace.",
            isolation: "worktree",
            target: {
              providerInstanceId: codexInstanceId,
              model: "gpt-5.4",
              projectId: targetProjectId,
            },
            mode: "async",
            clientRequestId: "cross-project-non-git-worktree",
          });
          assert.equal(commands.length, 1);
          assert.equal((commands[0] as { projectId?: unknown }).projectId, targetProjectId);
          assert.deepEqual((commands[0] as { workspaceStrategy?: unknown }).workspaceStrategy, {
            type: "worktree",
            baseRef: "HEAD",
          });
          assert.deepEqual(childRepoRequests, [
            { projectId: targetProjectId, parentWorktreePath: null },
          ]);
        }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "passes explicit worktree baseRef, branch, and startFromOrigin across projects and returns worktreePath and branch",
    () =>
      Effect.gen(function* () {
        const targetProjectId = ProjectId.make("project:business-repo");
        const targetWorkspaceRoot = "/work/business-repo";
        const expectedWorktreePath = "/Users/me/.t3-ct/worktrees/business-repo/PROJ-123";
        const expectedBranch = "PROJ-123";
        const commands: Array<unknown> = [];
        const checkedWorktrees: Array<{
          readonly projectId: ProjectId;
          readonly workspaceStrategy: unknown;
        }> = [];
        let resolveCommitCalls = 0;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const childWithWorktree: OrchestrationV2ThreadProjection = {
          ...childProjection,
          thread: {
            ...childProjection.thread,
            projectId: targetProjectId,
            worktreePath: expectedWorktreePath,
            branch: expectedBranch,
          },
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          serverConfigLayer,
          ServerSettings.layerTest(),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childWithWorktree,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
            childWorktreeRepositories: () => Effect.undefined,
            checkWorktreeBase: (req) => {
              checkedWorktrees.push({
                projectId: req.projectId,
                workspaceStrategy: req.workspaceStrategy,
              });
              return Effect.void;
            },
          }),
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolveCommit: () => {
              resolveCommitCalls += 1;
              return Effect.succeed({ commitSha: "deadbeef", branch: "main" } as never);
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeed(
                id === targetProjectId
                  ? Option.some({
                      id: targetProjectId,
                      title: "business-repo",
                      workspaceRoot: targetWorkspaceRoot,
                    } as never)
                  : Option.none(),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Implement PROJ-123 in business-repo.",
            isolation: "worktree",
            worktree: {
              baseRef: "origin/develop",
              branch: expectedBranch,
              startFromOrigin: true,
            },
            target: {
              providerInstanceId: codexInstanceId,
              model: "gpt-5.4",
              projectId: targetProjectId,
            },
            mode: "async",
            clientRequestId: "cross-project-managed-worktree",
          });
          assert.equal(resolveCommitCalls, 0);
          assert.equal(commands.length, 1);
          assert.deepEqual(checkedWorktrees, [
            {
              projectId: targetProjectId,
              workspaceStrategy: {
                type: "worktree",
                baseRef: "origin/develop",
                branch: expectedBranch,
                startFromOrigin: true,
              },
            },
          ]);
          assert.deepEqual((commands[0] as { workspaceStrategy?: unknown }).workspaceStrategy, {
            type: "worktree",
            baseRef: "origin/develop",
            branch: expectedBranch,
            startFromOrigin: true,
          });
          assert.equal(result.worktreePath, expectedWorktreePath);
          assert.equal(result.branch, expectedBranch);

          const statusResult = yield* service.taskStatus(scope, taskId);
          assert.equal(statusResult.worktreePath, expectedWorktreePath);
          assert.equal(statusResult.branch, expectedBranch);
        }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("rejects delegate_task worktree options without isolation 'worktree'", () =>
    Effect.gen(function* () {
      const commands: Array<unknown> = [];
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        serverConfigLayer,
        ServerSettings.layerTest(),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const exit = yield* Effect.exit(
          service.delegateTask(scope, {
            task: "Should fail without isolation worktree.",
            worktree: { baseRef: "origin/develop", branch: "PROJ-123" },
            clientRequestId: "reject-worktree-without-isolation",
          }),
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.equal(commands.length, 0);
      }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "fails early without dispatching when checkWorktreeBase rejects explicit worktree options",
    () =>
      Effect.gen(function* () {
        const targetProjectId = ProjectId.make("project:business-repo");
        const commands: Array<unknown> = [];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          serverConfigLayer,
          ServerSettings.layerTest(),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
            childWorktreeRepositories: () => Effect.undefined,
            checkWorktreeBase: () =>
              Effect.fail(
                new ThreadLaunchService.ThreadLaunchBranchExistsError({
                  projectId: targetProjectId,
                  projectTitle: "business-repo",
                  branch: "PROJ-123",
                }),
              ),
          }),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeed(
                id === targetProjectId
                  ? Option.some({
                      id: targetProjectId,
                      title: "business-repo",
                      workspaceRoot: "/work/business-repo",
                    } as never)
                  : Option.none(),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const exit = yield* Effect.exit(
            service.delegateTask(scope, {
              task: "Try creating an already-existing branch.",
              isolation: "worktree",
              worktree: {
                baseRef: "origin/develop",
                branch: "PROJ-123",
                startFromOrigin: true,
              },
              target: {
                providerInstanceId: codexInstanceId,
                model: "gpt-5.4",
                projectId: targetProjectId,
              },
              clientRequestId: "reject-existing-branch",
            }),
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.equal(commands.length, 0);
        }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))));
      }),
  );
});
