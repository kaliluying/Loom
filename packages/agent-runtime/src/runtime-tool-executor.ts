import type { AsyncLocalStorage } from "node:async_hooks";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  isToolsOutputParams,
  type AgentEventEnvelope,
  type CommandShellOption,
  type Mode,
} from "@loom/shared";
import { isRecord, toJsonObject, toJsonValue } from "./agent-messages.js";
import type { DelegationRegistry } from "./delegation-registry.js";
import { checkGenUiFragment, genUiFragmentCheckNote, isGenUiFragmentPath } from "./gen-ui-fragment-check.js";
import type { RuntimeHost } from "./host-client.js";
import { visionFromModelConfig } from "./model-capabilities.js";
import { imageGenerationOutputSchema } from "./image-generation/tool.js";
import { scheduledToolParameters } from "./scheduled-tools.js";
import {
  BASH_PATCH_FAILURE_KEY,
  MAX_MUTATION_RECOVERY_FAILURES,
  RECOVERABLE_MUTATION_ERROR_CODES,
  isPatchCommand,
  mutationFailureKey,
  mutationTerminationMessage,
} from "./mutation-recovery.js";
import type { PathMutex } from "./path-lock.js";
import type { ProjectInstructions } from "./project-instructions.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { safeJson } from "./runtime-helpers.js";
import type { PluginToolDef } from "./runtime-match.js";
import {
  READ_ONLY_CORE_TOOLS,
  TOOL_ABORT_GRACE_MS,
  TOOL_OUTPUT_UPDATE_THROTTLE_MS,
  appendToolProgress,
  commandTimeoutMs,
  normalizeToolParams,
  pathParam,
  requireAliasedParams,
} from "./tool-call-shaping.js";
import { PATH_MUTATING_TOOLS } from "./tool-catalog.js";
import { hostContentBlockText, withoutInlineBinary } from "./tool-result-blocks.js";

/**
 * Host contract for executing core Host-backed tool calls with streaming
 * progress, abort racing, path mutex locking, mutation recovery tracking,
 * image block projection, and GenUI fragment validation.
 */
export interface RuntimeToolExecutorHost {
  readonly sessionId: string;
  readonly turnId: string | undefined;
  readonly host: RuntimeHost;
  readonly hostTaskLeases: boolean;
  readonly provider: RuntimeProviderConfig;
  readonly mode: Mode;
  readonly workspaceRoot: string | undefined;
  readonly projectPath: string | undefined;
  readonly scratchDir: string | undefined;
  readonly visualizationsDir: string | undefined;
  readonly commandShell: CommandShellOption;
  readonly pluginTools: PluginToolDef[];
  readonly delegations: DelegationRegistry;
  readonly writeLocks: PathMutex;
  readonly instructionExecution: AsyncLocalStorage<(instructions: ProjectInstructions | undefined) => void>;
  readonly preparedPathToolArgs: WeakMap<object, unknown>;
  readonly builtinTools: WeakSet<AgentTool>;
  readonly activeToolProgressCleanups: Set<(flush: boolean) => void>;
  readonly activeToolAborts: Set<() => void>;
  readonly failedHostToolCalls: Set<string>;
  readonly mutationOwners: Map<string, string>;
  readonly mutationFailureCounts: Map<string, number>;
  readonly mutationRecoveryGraces: Set<string>;
  readonly terminatingToolCalls: Set<string>;
  pendingMutationTermination: {
    kind: "edit" | "patch-command";
    target: string;
    lastErrorCode?: string;
  } | undefined;
  pathLockKey(toolCallId: string, params: unknown): string;
  loadPathInstructions(
    toolName: string,
    params: unknown,
    apply?: (instructions: ProjectInstructions | undefined) => void,
  ): Promise<void>;
  waitForBatchWritableDelegations(toolCallId: string, signal?: AbortSignal): Promise<void>;
  applyProjectInstructions(resolved: ProjectInstructions | undefined): void;
  clearMutationRecovery(owner: string): void;
  emit(event: AgentEventEnvelope["event"], turnId?: string): void;
}

export function createBuiltinToolExecutor(
  host: RuntimeToolExecutorHost,
  describe: (toolName: string) => string,
  parameters: Record<string, Parameters<typeof Type.Object>[0]>,
): (toolName: string) => AgentTool {
  const exec = (toolName: string): AgentTool => {
    const run: AgentTool["execute"] = async (
      toolCallId,
      params,
      signal,
      onUpdate,
    ) => {
      const hostTurnId = host.turnId;
      const hostTaskId = host.hostTaskLeases
        ? host.mutationOwners.get(toolCallId)
        : undefined;
      const mutationPath = PATH_MUTATING_TOOLS.has(toolName) && isRecord(params) && typeof params.path === "string"
        ? await mutationFailureKey(
            params.path,
            host.workspaceRoot ?? host.projectPath ?? host.scratchDir,
          )
        : undefined;
      const isBash = toolName === "Bash";
      const timeoutMs = isBash ? commandTimeoutMs(params) : undefined;
      let progress = "";
      let progressDirty = false;
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let abortRequested = false;
      let cleaned = false;
      let abortError: unknown;
      let abortPromise: Promise<void> | undefined;
      let cleanup: (flush: boolean) => void = () => undefined;
      const flushProgress = () => {
        progressTimer = undefined;
        if (!onUpdate || !progress || !progressDirty) return;
        progressDirty = false;
        try {
          onUpdate({
            content: [{ type: "text", text: progress }],
            details: { output: progress },
          });
        } catch {
          // Progress is advisory; a renderer callback must not fail the tool.
        }
      };
      const scheduleProgress = () => {
        if (!onUpdate || progressTimer || settled) return;
        progressTimer = setTimeout(flushProgress, TOOL_OUTPUT_UPDATE_THROTTLE_MS);
      };
      const unsubscribeOutput = isBash && host.host.onNotification
        ? host.host.onNotification((method, params) => {
            if (
              settled ||
              method !== "tools.output" ||
              !isToolsOutputParams(params) ||
              params.sessionId !== host.sessionId ||
              params.toolCallId !== toolCallId ||
              params.commandShellId !== host.commandShell.id
            ) {
              return;
            }
            progress = appendToolProgress(progress, params.chunk);
            progressDirty = true;
            scheduleProgress();
          })
        : undefined;
      // Read-only core tools may be abandoned locally if host-core is still
      // waiting on a blocking read/search. Mutating, MCP, and plugin calls
      // must settle before the turn is reported stopped. Bash and image
      // generation retain their host process-abort path and grace window.
      const hostAbortsProcess = isBash || toolName === "GenerateImages";
      const canAbandonWait = READ_ONLY_CORE_TOOLS.has(toolName);
      const abortedMarker = Symbol("tool-aborted");
      let resolveAborted: (marker: typeof abortedMarker) => void = () => undefined;
      const aborted = new Promise<typeof abortedMarker>((resolve) => {
        resolveAborted = resolve;
      });
      let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
      let stopped = false;
      const abort = () => {
        if (abortRequested || settled) return;
        abortRequested = true;
        abortPromise = host.host
          .call("tools.abort", {
            sessionId: host.sessionId,
            ...(host.hostTaskLeases && hostTurnId ? { turnId: hostTurnId } : {}),
            ...(hostTaskId ? { taskId: hostTaskId } : {}),
            toolCallId,
            toolName,
          })
          .then(
            () => undefined,
            (error) => {
              abortError = error;
            },
          );
        // Release progress/output resources before arming the grace window:
        // cleanup is idempotent and must not race the timer it would clear.
        cleanup(true);
        if (hostAbortsProcess) {
          // Bounded window for the partial output the host collected before
          // the kill; past it the turn ends regardless.
          abortGraceTimer = setTimeout(
            () => resolveAborted(abortedMarker),
            TOOL_ABORT_GRACE_MS,
          );
        } else if (canAbandonWait) {
          // These tools are read-only, so returning before their host-side
          // work drains cannot leave a write or external action behind.
          resolveAborted(abortedMarker);
        }
      };
  
      cleanup = (flush: boolean) => {
        if (cleaned) return;
        cleaned = true;
        settled = true;
        if (progressTimer) clearTimeout(progressTimer);
        if (flush) flushProgress();
        unsubscribeOutput?.();
        signal?.removeEventListener("abort", abort);
        host.activeToolProgressCleanups.delete(cleanup);
        host.activeToolAborts.delete(abort);
      };
      host.activeToolProgressCleanups.add(cleanup);
      if (signal?.aborted) {
        cleanup(false);
        throw Object.assign(new Error("tool execution aborted before it started"), {
          errorCode: "TOOL_ABORTED",
        });
      }
      if (signal) {
        signal.addEventListener("abort", abort, { once: true });
      }
      host.activeToolAborts.add(abort);
  
      let result: {
        ok: boolean;
        content: unknown;
        isError?: boolean;
        errorCode?: string;
        denied?: boolean;
      } | undefined;
      let executionError: unknown;
      let executionFailed = false;
      try {
        const execution = host.host.call<{
            ok: boolean;
            content: unknown;
            isError?: boolean;
            errorCode?: string;
            denied?: boolean;
          }>("tools.execute", {
            sessionId: host.sessionId,
            turnId: hostTurnId,
            toolCallId,
            toolName,
            args: params,
            ...(hostTaskId ? { taskId: hostTaskId } : {}),
            mode: host.mode,
            ...(isBash
              ? {
                  expectedCommandShellId: host.commandShell.id,
                  expectedCommandShellDialect: host.commandShell.dialect,
                  timeoutMs,
                  ...(isRecord(params) && params.runInBackground === true
                    ? { runInBackground: true }
                    : {}),
                }
              : {}),
            ...(toolName.startsWith("plugin_")
              ? (() => {
                  const def = host.pluginTools.find(
                    (tool) => tool.name === toolName,
                  );
                  return {
                    declaredRisk: def?.risk,
                    // Plan-safe action list lets host-core admit the
                    // plugin tool in Plan/Goal modes (ADR 0211).
                    ...(Array.isArray(def?.planSafeActions) &&
                    def!.planSafeActions.length > 0
                      ? { planSafeActions: [...def!.planSafeActions] }
                      : {}),
                  };
                })()
              : {}),
            // A delegate's tool call carries its definition's permission
            // scope (ADR 0089); the host resolves the call under that scope
            // instead of the session mode. Parent calls never carry it.
            ...(host.delegations.permissionScope(toolCallId) !== undefined
              ? { permissionScope: host.delegations.permissionScope(toolCallId) }
              : {}),
            // A Write/Edit delegate of an isolated session runs in its own
            // worktree; host-core resolves the key against its registry.
            ...(host.delegations.worktreeKey(toolCallId) !== undefined
              ? { delegationId: host.delegations.worktreeKey(toolCallId) }
              : {}),
          });
        // #1767: read-only host work must not keep the user-facing turn open
        // indefinitely. Other tool classes deliberately wait for the Host
        // result so a write or extension action cannot outlive a reported
        // stop.
        const raced = await Promise.race([execution, aborted]);
        if (raced === abortedMarker) {
          stopped = true;
        } else {
          result = raced;
        }
      } catch (error) {
        executionFailed = true;
        executionError = error;
      } finally {
        host.delegations.clearPermissionScope(toolCallId);
        cleanup(true);
        // cleanup is a no-op once the abort path has run, so the grace timer
        // it armed is released here instead.
        if (abortGraceTimer) clearTimeout(abortGraceTimer);
      }
      if (abortPromise) await abortPromise;
      if (abortError) throw abortError;
      if (stopped) {
        throw Object.assign(
          new Error(`tool execution aborted while ${toolName} was running`),
          { errorCode: "TOOL_ABORTED" },
        );
      }
      if (executionFailed) throw executionError;
      if (!result) throw new Error("tool execution returned no result");
      const recordParams = isRecord(params) ? params : undefined;
      const failedToolExecution = !result.ok && result.denied !== true;
      const failedEditPath =
        toolName === "Edit" &&
        failedToolExecution &&
        typeof recordParams?.path === "string"
          ? recordParams.path
          : undefined;
      const failedPatchCommand =
        toolName === "Bash" &&
        failedToolExecution &&
        isPatchCommand(recordParams?.command);
      const mutationOwner = host.mutationOwners.get(toolCallId);
      const targetKey = failedEditPath
        ? mutationPath
        : failedPatchCommand
          ? BASH_PATCH_FAILURE_KEY
          : undefined;
      const failureKey = targetKey
        ? `${mutationOwner ?? "parent"}\0${targetKey}`
        : undefined;
      const mutationFailureKind = failedEditPath
        ? "edit"
        : failedPatchCommand
          ? "patch-command"
          : undefined;
      // A recoverable code is forgiven once per path, not once per call: a
      // stale tag followed by unseen lines is two different honest failures,
      // while the same code twice on the same path is a model that ignored
      // what the first error told it.
      const graceKey =
        failureKey !== undefined &&
        typeof result.errorCode === "string" &&
        RECOVERABLE_MUTATION_ERROR_CODES.has(result.errorCode)
          ? `${failureKey} ${result.errorCode}`
          : undefined;
      const grantedRecoveryGrace =
        graceKey !== undefined && !host.mutationRecoveryGraces.has(graceKey);
      if (graceKey !== undefined && grantedRecoveryGrace) {
        host.mutationRecoveryGraces.add(graceKey);
      }
      const mutationFailureAttempt =
        failureKey && !grantedRecoveryGrace
          ? (host.mutationFailureCounts.get(failureKey) ?? 0) + 1
          : undefined;
      const terminateAfterMutationFailure =
        mutationFailureAttempt !== undefined &&
        mutationFailureAttempt >= MAX_MUTATION_RECOVERY_FAILURES;
      if (failureKey && mutationFailureAttempt !== undefined) {
        host.mutationFailureCounts.set(failureKey, mutationFailureAttempt);
      }
      // The guard counts consecutive failures. A write that landed is
      // progress, so it clears that path's history instead of leaving one
      // stale strike to terminate the next unrelated failure.
      if (!failureKey && result.ok) {
        const succeededTarget =
          PATH_MUTATING_TOOLS.has(toolName) && typeof recordParams?.path === "string"
            ? mutationPath
            : toolName === "Bash" && isPatchCommand(recordParams?.command)
              ? BASH_PATCH_FAILURE_KEY
              : undefined;
        const succeededKey = succeededTarget
          ? `${mutationOwner ?? "parent"}\0${succeededTarget}`
          : undefined;
        if (succeededKey !== undefined) {
          host.mutationFailureCounts.delete(succeededKey);
          for (const key of host.mutationRecoveryGraces) {
            if (key.startsWith(`${succeededKey} `)) {
              host.mutationRecoveryGraces.delete(key);
            }
          }
        }
      }
      if (terminateAfterMutationFailure) {
        host.terminatingToolCalls.add(toolCallId);
        // The loop stops after this batch, so nothing downstream would
        // explain why. Hold the reason for agent_end to turn into a visible
        // row instead of a turn that just ends.
        if (!mutationOwner) {
          host.pendingMutationTermination = {
            kind: mutationFailureKind ?? "edit",
            target: failedEditPath ?? "the patch command",
            ...(typeof result.errorCode === "string"
              ? { lastErrorCode: result.errorCode }
              : {}),
          };
        } else {
          const kind = mutationFailureKind ?? "edit";
          host.delegations.setMutationTermination(toolCallId, {
            code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
            message: mutationTerminationMessage(
              kind,
              failedEditPath ?? "the patch command",
              result.errorCode,
            ),
          });
        }
      }
      const rawContent = result.content;
      const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
      let text: string;
      let details: unknown = rawContent;
      let structuredContent: ReturnType<typeof toJsonValue> | undefined;
      const vision = visionFromModelConfig(host.provider.modelConfig);
      // Collect image blocks from a content-block array; only well-formed
      // image entries ({ type, data, mimeType }) are accepted.
      const collectImageBlocks = (blocks: unknown[]): void => {
        for (const block of blocks) {
          if (
            isRecord(block) &&
            block.type === "image" &&
            typeof block.data === "string" &&
            typeof block.mimeType === "string"
          ) {
            if (vision) {
              imageBlocks.push({
                type: "image",
                data: block.data,
                mimeType: block.mimeType,
              });
            }
          }
        }
      };
      if (typeof rawContent === "string") {
        text = rawContent;
      } else if (Array.isArray(rawContent)) {
        // Plugin tools may return a bare content-block array
        // ([{ type: "text" }, { type: "image" }]); render the text blocks
        // and hand images to the model instead of stringifying (#1360).
        const textParts: string[] = [];
        for (const block of rawContent) {
          const blockText = hostContentBlockText(block);
          if (blockText !== undefined) textParts.push(blockText);
        }
        collectImageBlocks(rawContent);
        text =
          textParts.join("\n") ||
          JSON.stringify(withoutInlineBinary(rawContent), null, 2);
        details = { blocks: rawContent, imageCount: imageBlocks.length };
      } else if (isRecord(rawContent) && Array.isArray(rawContent.content)) {
        // MCP tools return `content: [{ type: "image" | "text", ... }]`.
        const contentBlocks = rawContent.content;
        const textParts: string[] = [];
        for (const block of contentBlocks) {
          const blockText = hostContentBlockText(block);
          if (blockText !== undefined) textParts.push(blockText);
        }
        collectImageBlocks(contentBlocks);
        text =
          textParts.join("\n") ||
          JSON.stringify(withoutInlineBinary(rawContent), null, 2);
        details = { ...rawContent, imageCount: imageBlocks.length };
        if (rawContent.structuredContent !== undefined) {
          structuredContent = toJsonValue(rawContent.structuredContent);
        }
      } else if (isRecord(rawContent) && Array.isArray(rawContent.images)) {
        text =
          typeof rawContent.text === "string"
            ? rawContent.text
            : JSON.stringify(
                { ...rawContent, images: undefined },
                null,
                2,
              );
        for (const image of rawContent.images) {
          if (
            !isRecord(image) ||
            typeof image.data !== "string" ||
            typeof image.mimeType !== "string"
          ) {
            continue;
          }
          if (vision) {
            imageBlocks.push({
              type: "image",
              data: image.data,
              mimeType: image.mimeType,
            });
          }
        }
        const { images: _images, ...rest } = rawContent;
        details = {
          ...rest,
          ...(typeof rawContent.path === "string" ? { path: rawContent.path } : {}),
          imageCount: imageBlocks.length,
        };
      } else {
        text = JSON.stringify(rawContent, null, 2);
        if (
          toolName === "GenerateImages" &&
          isRecord(rawContent) &&
          rawContent.kind === "generated-images"
        ) {
          structuredContent = toJsonValue(rawContent);
        }
      }
      if (!result.ok) host.failedHostToolCalls.add(toolCallId);
      // A visualization fragment gets one cheap static check in its Write
      // result, so a broken card is fixed in one Edit instead of left blank.
      if (
        toolName === "Write" &&
        result.ok &&
        typeof recordParams?.content === "string" &&
        isGenUiFragmentPath(recordParams.path, host.visualizationsDir)
      ) {
        const issues = checkGenUiFragment(recordParams.content);
        if (issues.length > 0) text += `\n${genUiFragmentCheckNote(issues)}`;
      }
      return {
        content: [{ type: "text", text }, ...imageBlocks],
        details,
        ...(structuredContent !== undefined ? { structuredContent } : {}),
        ...(terminateAfterMutationFailure ? { terminate: true } : {}),
        isError: result.isError === true || result.ok === false,
      };
    };
    return {
      name: toolName,
      label: toolName,
      description: describe(toolName),
      parameters: Type.Object(
        scheduledToolParameters[toolName] ?? parameters[toolName] ?? { command: Type.String() },
      ),
      ...(toolName === "GenerateImages" ? { outputSchema: imageGenerationOutputSchema } : {}),
      // Normalizing here, above the write lock, means every consumer below
      // this line — the lock key, the host call, the transcript record — sees
      // canonical argument names only (D273).
      execute: async (toolCallId, rawParams, signal, onUpdate) => {
        const prepared = typeof rawParams === "object" && rawParams !== null
          && host.preparedPathToolArgs.has(rawParams);
        const params = prepared
          ? host.preparedPathToolArgs.get(rawParams as object)
          : normalizeToolParams(toolName, rawParams);
        if (prepared) host.preparedPathToolArgs.delete(rawParams as object);
        requireAliasedParams(toolName, params);
        if (READ_ONLY_CORE_TOOLS.has(toolName) && host.delegations.running().some((record) => record.writable)) {
          await host.waitForBatchWritableDelegations(toolCallId, signal);
        }
        // Direct/internal invocations retain preflight. pi invocations have
        // already committed instructions in the ordered preparation phase.
        if (!prepared) await host.loadPathInstructions(toolName, params, host.instructionExecution.getStore());
        if (PATH_MUTATING_TOOLS.has(toolName)) {
          return host.writeLocks.run(
            host.pathLockKey(toolCallId, params),
            () => run(toolCallId, params, signal, onUpdate),
          );
        }
        if (toolName === "Read") {
          return host.writeLocks.read(
            host.pathLockKey(toolCallId, params),
            () => run(toolCallId, params, signal, onUpdate),
          );
        }
        return run(toolCallId, params, signal, onUpdate);
      },
    };
  };
  return exec;
}
