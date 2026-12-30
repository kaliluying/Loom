import type { AgentTool } from "@earendil-works/pi-agent-core";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import {
  GEN_UI_SKILL_ID,
  MAX_ASK_TOOL_QUESTION_CHARS,
  formatAskToolOutput,
  isToolsOutputParams,
  proposalKindForMode,
  type AskToolQuestion,
  type AskToolRequest,
  type CommandShellOption,
  type Mode,
  type ProposalKind,
  type SubagentDefinition,
} from "@loom/shared";
import { isRecord, toJsonObject, toJsonValue } from "./agent-messages.js";
import type { TrustedExtensionRunner } from "./extensions/runner.js";
import {
  imageGenerationDescription,
  imageGenerationOutputSchema,
  imageGenerationParameters,
} from "./image-generation/tool.js";
import type { PluginSkillDef } from "./plugin-skills-prompt.js";
import { SKILL_TOOL_NAME } from "./plugin-skills-prompt.js";
import { scheduledToolDescriptions, scheduledToolParameters } from "./scheduled-tools.js";
import { computerUseToolDescriptions, computerUseToolParameters } from "./computer-use-tools.js";
import { todoWriteDescription, todoWriteParameters } from "./todo-tool.js";
import {
  MAX_ACCEPTED_COMMAND_TIMEOUT,
  MAX_COMMAND_TIMEOUT_SECONDS,
  MIN_COMMAND_TIMEOUT_SECONDS,
  aliasParam,
  commandShellToolDescription,
  formatScratchDirForShell,
  pathParam,
  shellScratchVariable,
} from "./tool-call-shaping.js";
import { ASK_TOOL_NAME } from "./tool-catalog.js";
import { createBuiltinToolExecutor, type RuntimeToolExecutorHost } from "./runtime-tool-executor.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import type { PluginToolDef } from "./runtime-match.js";

/**
 * Host contract for assembling the full tool definition list passed into
 * the runtime tool catalog.
 */
export interface RuntimeToolSpecsHost extends RuntimeToolExecutorHost {
  readonly scratchDir: string | undefined;
  readonly visualizationsDir: string | undefined;
  readonly projectPath: string | undefined;
  readonly workspaceRoot: string | undefined;
  readonly commandShell: CommandShellOption;
  readonly pluginSkills: PluginSkillDef[];
  readonly subagents: SubagentDefinition[];
  readonly compactionEnabled: boolean;
  readonly extensionRunner: TrustedExtensionRunner | undefined;
  readonly provider: RuntimeProviderConfig;
  readonly mode: Mode;
  readonly pluginTools: PluginToolDef[];
  normalizeAskQuestions(params: unknown): AskToolQuestion[] | undefined;
  waitForAskTool(request: AskToolRequest, signal?: AbortSignal): Promise<Array<string[] | null>>;
  buildEnterModeTool(kind: ProposalKind): AgentTool;
  buildSubmitTool(kind: ProposalKind): AgentTool;
  buildSubagentTool(): AgentTool;
  buildSubagentWaitTool(): AgentTool;
  buildSubagentListTool(): AgentTool;
  buildSubagentStopTool(): AgentTool;
  buildContextCompactionTool(): AgentTool;
}

export function buildRuntimeToolDefinitions(host: RuntimeToolSpecsHost): AgentTool[] {
  const scratchPathHint = host.scratchDir
    ? " `path` is workspace-relative, or an absolute path inside the session scratch directory."
    : "";
  const externalPathHint =
    " An explicit path outside the workspace and session scratch roots requires permission unless the effective mode is Auto.";
  const describe = (toolName: string): string => {
    if (toolName === "GenerateImages") return imageGenerationDescription;
    if (scheduledToolDescriptions[toolName]) return scheduledToolDescriptions[toolName];
    if (computerUseToolDescriptions[toolName]) return computerUseToolDescriptions[toolName];
    switch (toolName) {
      case "BrowserPreview":
        return "Open an HTML file in loom's built-in browser panel. `path` may be relative to a project folder or this session's scratch directory, or an absolute path inside those roots. No project is required for scratch previews. The preview live-reloads on later edits to the file or its sibling assets, so call once per page.";
      case "Read":
        return (
          "Read a bounded window from an existing regular text file, never a directory. " +
          "The result always includes `totalLines` so you know the file\'s scale upfront. " +
          "`content` is line-numbered (`N:`) under a `[path#TAG]` header; `tag` is the whole-file 4-hex Edit anchor. " +
          "`truncated` is true only when this window was cut short, not merely because the file continues. " +
          "For files beyond the default window, use Grep to locate the target content first, then Read " +
          "the relevant range with `offset` and `limit`. Activate and use Glob " +
          "when a directory must be listed or the file name is uncertain." +
          `${scratchPathHint}${externalPathHint}`
        );
      case "Glob":
        return (
          "List files by glob pattern, newest first. Use `path` to scope the " +
          "directory and `limit` to bound results; patterns use `/` as a " +
          "portable separator." +
          `${scratchPathHint}${externalPathHint}`
        );
      case "Grep":
        return (
          "Search file contents with a Rust-compatible regex. `path` may name one file " +
          "or a directory tree. Use `path` and " +
          "`include` to narrow the scan, `headLimit` to bound results, and " +
          'outputMode: "filesWithMatches" or "count" when content is unnecessary; ' +
          "`path` accepts portable relative paths." +
          `${scratchPathHint}${externalPathHint}`
        );
      case "RepoMap":
        return (
          "Generate a compact repository structure and exported symbol map ranked by " +
          "internal import centrality, focus files, and optional query terms. Use `path` " +
          "to scope to a directory and `maxChars` or `maxTokens` to bound output size." +
          `${scratchPathHint}${externalPathHint}`
        );
      case "SymbolSearch":
        return (
          "Search exact symbol definitions (functions, classes, interfaces, types, structs, " +
          "traits, methods) across the workspace symbol index. Ranked by exact > prefix > " +
          "substring match with exported status and compact signatures." +
          `${scratchPathHint}${externalPathHint}`
        );
      case "Write":
        return `Create or overwrite a file. Deliverables go into the workspace; temporary/intermediate files go into the scratch directory.${scratchPathHint}${externalPathHint}`;
      case "Edit":
        return `Replace, insert, or delete lines in an existing file. Names positions and supplies new content only — never old_string. Required: path, tag (4 hex from the latest Read/Grep/Write/Edit), ops. Ops: PUT N.=M: replace inclusive lines N–M; PUT <N: insert before N; PUT >N: insert after N; PUT >$: append; CUT N.=M delete; REM delete the file; MV DEST rename after other ops. Body rows are + plus the final line text. Every PUT with body rows must include the trailing colon, for example PUT 48.=48:; PUT 48.=48 followed by + rows is invalid. A colonless PUT is only for a register paste such as PUT <1 @name. No -old or context rows. Ranges name only the lines being changed. Re-ground on the tag returned by every successful write. After one failed Edit, classify the error: Read the live file for a stale tag or unseen lines (or retry unchanged on a complete EDIT_LINES_UNSEEN reveal), but correct syntax or range errors directly; do not guess. Do not edit the same path concurrently.${scratchPathHint}${externalPathHint}`;
      case "Bash":
        return `${commandShellToolDescription(host.commandShell, host.scratchDir)} Use Edit or Write instead of apply_patch, git apply, or patch; do not retry a failed shell patch command repeatedly.`;
      case "TodoWrite":
        return todoWriteDescription;
      case ASK_TOOL_NAME:
        return `Ask the user one or more questions. Keep each question to ${MAX_ASK_TOOL_QUESTION_CHARS} characters or fewer. Use Markdown in question text and option labels when formatting helps (for example, emphasis, inline code, or lists); the desktop card renders it safely. Plain strings and existing { label, description? } options are accepted; descriptions remain plain text and answers return the selected source label. The card always provides a custom user-input option.`;
      case "PluginScaffold":
        return "Create a loom plugin from a template and load it for development. `directory` is workspace-relative and must be empty or new; `template` is one of panel-basic, agent-tool-basic, skill-pack, full-demo. Use this instead of hand-writing plugin files.";
      case "PluginCheck":
        return "Validate a loom plugin directory against every rule the installer enforces (manifest, entry file, panel, skills, permissions, package limits). `directory` is workspace-relative. Run this before packaging.";
      case "PluginPack":
        return "Package a loom plugin directory into an installable dist/<id>-<version>.piplug. `directory` is workspace-relative. Runs the same validation as PluginCheck first and refuses to package a plugin with errors. Never build a .piplug with shell tools — the installer only accepts uncompressed archives.";
      default:
        return `${toolName} tool via loom host-core`;
    }
  };
  // One entry per tool: the shapes diverge enough that a chain of ternaries
  // stopped being readable.
  const parameters: Record<string, Parameters<typeof Type.Object>[0]> = {
    GenerateImages: imageGenerationParameters,
    TodoWrite: todoWriteParameters,
    ...computerUseToolParameters,
    Read: {
      path: pathParam(
        "Existing regular file only, never a directory; workspace-relative or explicitly approved.",
      ),
      file_path: aliasParam("path"),
      offset: Type.Optional(
        Type.Number({ minimum: 0, description: "0-based line offset; defaults to 0." }),
      ),
      limit: Type.Optional(
        Type.Number({ minimum: 1, description: "Maximum lines to return; defaults to 2000." }),
      ),
    },
    BrowserPreview: {
      path: pathParam("File to preview inside the session's project folders or scratch directory."),
      file_path: aliasParam("path"),
    },
    Glob: {
      pattern: pathParam("Glob pattern, for example **/*.ts."),
      query: aliasParam("pattern"),
      path: Type.Optional(
        Type.String({
          description:
            "Directory to search; defaults to the workspace root and accepts an absolute scratch path.",
        }),
      ),
      limit: Type.Optional(
        Type.Number({ minimum: 1, description: "Maximum entries; defaults to 100." }),
      ),
    },
    Grep: {
      pattern: pathParam("Rust-compatible regex matched per line."),
      query: aliasParam("pattern"),
      path: Type.Optional(
        Type.String({
          description:
            "File or directory to search; defaults to the workspace root and accepts an absolute scratch path.",
        }),
      ),
      include: Type.Optional(
        Type.String({ description: "Glob filter, for example **/*.{ts,tsx}." }),
      ),
      outputMode: Type.Optional(
        Type.Union([
          Type.Literal("content"),
          Type.Literal("filesWithMatches"),
          Type.Literal("count"),
        ]),
      ),
      headLimit: Type.Optional(
        Type.Number({ minimum: 1, description: "Maximum matches or files; defaults to 200." }),
      ),
      caseInsensitive: Type.Optional(Type.Boolean()),
    },
    RepoMap: {
      path: Type.Optional(
        Type.String({ description: "Optional directory to scope the repo map." }),
      ),
      maxChars: Type.Optional(
        Type.Number({ minimum: 400, maximum: 32_000, description: "Maximum output characters; defaults to 6000." }),
      ),
      maxTokens: Type.Optional(
        Type.Number({ minimum: 100, maximum: 8_000, description: "Approximate token budget (4 chars/token)." }),
      ),
      focusFiles: Type.Optional(
        Type.Array(Type.String(), { description: "Workspace-relative files to prioritize in the map." }),
      ),
      query: Type.Optional(
        Type.String({ description: "Optional keywords to boost matching files and symbols." }),
      ),
    },
    SymbolSearch: {
      query: Type.String({ description: "Symbol name, prefix, or substring to locate." }),
      kind: Type.Optional(
        Type.String({
          description: "Optional kind filter (function, class, interface, type, enum, method, struct, trait, impl, namespace, const).",
        }),
      ),
      path: Type.Optional(
        Type.String({ description: "Optional directory to scope the symbol search." }),
      ),
      limit: Type.Optional(
        Type.Number({ minimum: 1, maximum: 200, description: "Maximum symbol matches; defaults to 40." }),
      ),
    },
    Write: {
      path: pathParam("File to write; workspace-relative."),
      file_path: aliasParam("path"),
      content: Type.String(),
    },
    Edit: {
      path: pathParam("File to edit; workspace-relative."),
      file_path: aliasParam("path"),
      tag: Type.String({
        description: "4 uppercase hex from the latest Read, Grep, Write, or Edit for this path.",
      }),
      ops: Type.String({
        description:
          "One or more operation headers with + body rows, newline separated. A PUT with body rows must end its header with `:` (for example, `PUT 48.=48:`); `PUT 48.=48` followed by + rows is invalid. A colonless PUT is only for a register paste such as `PUT <1 @name`.",
      }),
    },
    Bash: {
      command: Type.String(),
      timeout: Type.Optional(
        Type.Number({
          minimum: MIN_COMMAND_TIMEOUT_SECONDS,
          // Models routinely send milliseconds; a wider schema bound lets the
          // runtime read the intent instead of burning the turn (D273 / D329).
          maximum: MAX_ACCEPTED_COMMAND_TIMEOUT,
          description:
            `Optional command timeout in seconds from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS}; defaults to 60 seconds.`,
        }),
      ),
      runInBackground: Type.Optional(
        Type.Boolean({
          description:
            "Start the command as a background task that outlives the turn (dev servers, watchers, builds). Returns backgroundTaskId immediately; ignored with timeout.",
        }),
      ),
    },
    PluginScaffold: {
      template: Type.String(),
      directory: Type.String(),
      id: Type.Optional(Type.String()),
      name: Type.Optional(Type.String()),
    },
    PluginCheck: { directory: Type.String() },
    PluginPack: { directory: Type.String() },
  };
  const exec = createBuiltinToolExecutor(host, describe, parameters);
  const askTool: AgentTool = {
    name: ASK_TOOL_NAME,
    label: "Ask questions",
    description: describe(ASK_TOOL_NAME),
    parameters: Type.Object({
      questions: Type.Array(
        Type.Object({
          question: Type.String({ maxLength: MAX_ASK_TOOL_QUESTION_CHARS }),
          options: Type.Array(
            Type.Union([
              Type.String(),
              Type.Object({
                label: Type.String(),
                description: Type.Optional(Type.String()),
              }),
            ]),
          ),
          multiSelect: Type.Optional(Type.Boolean()),
        }),
      ),
    }),
    executionMode: "sequential",
    execute: async (toolCallId, params, signal) => {
      const questions = host.normalizeAskQuestions(params);
      if (!questions) {
        return {
          content: [
            {
              type: "text",
              text: `${ASK_TOOL_NAME} requires 1–20 questions. Each question must contain 1–${MAX_ASK_TOOL_QUESTION_CHARS} characters and at least one option.`,
            },
          ],
          details: { errorCode: "ASKTOOL_INVALID_ARGUMENT" },
          isError: true,
        };
      }
      const request: AskToolRequest = {
        requestId: randomUUID(),
        sessionId: host.sessionId,
        toolCallId,
        questions,
      };
      const answers = await host.waitForAskTool(request, signal);
      const text = formatAskToolOutput(questions, answers);
      return {
        content: [{ type: "text", text }],
        details: { questions, answers },
      };
    },
  };
  
  // BrowserPreview is non-mutating (renders an existing workspace file in
  // the work panel browser), so it ships in every mode. PluginCheck only
  // reads a directory; PluginScaffold and PluginPack write and remain
  // Agent-only. Write/Edit keep guarded declarations in contract modes.
  const tools =
    host.mode === "agent"
      ? [
          "Read",
          "Bash",
          "Edit",
          "Write",
          "Glob",
          "Grep",
          "RepoMap",
          "SymbolSearch",
          "BrowserPreview",
          "PluginCheck",
          "TodoWrite",
        ]
      : ["Read", "Glob", "Grep", "RepoMap", "SymbolSearch", "BrowserPreview", "Bash", "Write", "Edit"];
  if (host.mode === "agent") {
    tools.push(
      "PluginScaffold",
      "PluginPack",
      "GenerateImages",
      ...Object.keys(scheduledToolParameters),
      ...Object.keys(computerUseToolParameters),
    );
  }
  const builtins = tools.map(exec);
  for (const tool of builtins) host.builtinTools.add(tool);
  
  // Plugins contribute Agent tools by default. Plan/Goal modes only
  // expose plugins that declare plan-safe actions (ADR 0211); the
  // host still enforces the per-action restriction at execute time.
  const visiblePluginTools =
    host.mode === "agent"
      ? host.pluginTools
      : host.pluginTools.filter(
          (def) =>
            Array.isArray(def.planSafeActions) &&
            def.planSafeActions.length > 0,
        );
  const pluginTools: AgentTool[] = visiblePluginTools.map((def) => {
    // Plan/Goal modes annotate the description so the model knows which
    // actions it may actually call.
    const baseDescription =
      def.description || `${def.name} plugin tool`;
    const description =
      host.mode !== "agent" &&
      Array.isArray(def.planSafeActions) &&
      def.planSafeActions.length > 0
        ? `${baseDescription} (${host.mode} mode: only ${def.planSafeActions.join(", ")} actions)`
        : baseDescription;
    return {
      name: def.name,
      label: def.name,
      description,
      parameters: (def.parameters ??
        Type.Object({})) as AgentTool["parameters"],
      ...(isRecord(def.outputSchema)
        ? { outputSchema: def.outputSchema as AgentTool["outputSchema"] }
        : {}),
      executionMode: "sequential" as const,
      execute: exec(def.name).execute,
    };
  });
  // Only offered when a plugin actually taught a skill; Electron main serves
  // it locally (host-core never sees the skill documents).
  const skillTools: AgentTool[] =
    host.mode === "agent" && host.pluginSkills.length
    ? [
        {
          name: SKILL_TOOL_NAME,
          label: "Skill",
          description:
            "Load the full instructions of one skill listed in the Skills section of your system prompt. Pass its exact id (for example \"demo.hello/release-notes\"). Returns the skill document; follow it for the current task.",
          parameters: Type.Object({
            id: Type.String({
              description: "Skill id exactly as listed in the Skills section.",
            }),
          }),
          execute: exec(SKILL_TOOL_NAME).execute,
        },
      ]
    : [];
  const modeTools =
    host.mode === "agent"
      ? [host.buildEnterModeTool("plan"), host.buildEnterModeTool("goal")]
      : [host.buildSubmitTool(host.mode)];
  // Keep configured delegation declarations stable across mode changes.
  // Contract modes reject execution before handlers can spawn/control a
  // delegate; publishing a schema never grants delegation permission.
  const subagentTools =
    host.subagents.length
      ? [
          host.buildSubagentTool(),
          host.buildSubagentWaitTool(),
          host.buildSubagentListTool(),
          host.buildSubagentStopTool(),
        ]
      : [];
  for (const tool of subagentTools) host.builtinTools.add(tool);
  const contextTools = host.compactionEnabled
    ? [host.buildContextCompactionTool()]
    : [];
  // Trusted extension tools are non-core: the per-mode allowlist and
  // ToolSearch deferral treat them like plugin tools (spec 16 §7).
  const extensionTools = host.extensionRunner?.getAgentTools() ?? [];
  return [
    ...builtins,
    askTool,
    ...pluginTools,
    ...skillTools,
    ...modeTools,
    ...subagentTools,
    ...contextTools,
    ...extensionTools,
  ];
}
