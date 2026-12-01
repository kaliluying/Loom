import { createServer, type ServerResponse } from "node:http";
import { CODEMODE_SOURCE_GRAMMAR } from "@earendil-works/pi-codemode/source";
import type { AgentEventEnvelope } from "@pi-desktop/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { DesktopAgentRuntime, type PluginToolDef } from "./runtime.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

type CapturedRequest = {
  tools: Array<{ name?: string; description?: string }>;
  input: Array<{ type?: string; name?: string; call_id?: string; output?: unknown }>;
};

function sendResponsesReply(
  res: ServerResponse,
  toolCall?: { name: string; args: Record<string, unknown>; callId?: string },
  textReply = "Done.",
) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (data: { type: string; [key: string]: unknown }) =>
    res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  send({ type: "response.created", response: { id: "resp_codemode" } });
  const callId = toolCall?.callId ?? "call_codemode_1";
  const item = toolCall
    ? {
        id: `fc_${callId}`,
        type: "function_call",
        call_id: callId,
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.args),
        status: "completed",
      }
    : {
        id: "msg_codemode",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: textReply, annotations: [] }],
      };
  send({
    type: "response.output_item.added",
    output_index: 0,
    item: toolCall ? { ...item, arguments: "", status: "in_progress" } : { ...item, content: [], status: "in_progress" },
  });
  send(
    toolCall
      ? {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: JSON.stringify(toolCall.args),
        }
      : {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: textReply,
        },
  );
  send({ type: "response.output_item.done", output_index: 0, item });
  send({
    type: "response.completed",
    response: {
      id: "resp_codemode",
      status: "completed",
      output: [item],
      usage: {
        input_tokens: 10,
        output_tokens: 10,
        total_tokens: 20,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  });
  res.end();
}

async function startFixtureServer(
  handler: (req: CapturedRequest, res: ServerResponse, round: number) => void,
) {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const parsed = JSON.parse(raw) as CapturedRequest;
    requests.push(parsed);
    handler(parsed, res, requests.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address missing");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const provider: RuntimeProviderConfig = {
    id: "fixture",
    name: "Fixture",
    baseUrl,
    modelId: "fixture-model",
    apiKey: "fixture-not-real",
    apiStyle: "responses",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
    modelConfig: {
      source: "generic",
      name: "Fixture",
      baseUrl,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 2_000,
    },
  };
  return { provider, requests };
}

function createCodemodeRuntime(
  provider: RuntimeProviderConfig,
  options: {
    mode?: "agent" | "plan" | "goal";
    hostCall?: (method: string, params?: unknown) => Promise<unknown>;
    onEvent?: (event: AgentEventEnvelope) => void;
    subagents?: Array<{
      name: string;
      description: string;
      tools: string[];
      inheritTools?: boolean;
      prompt: string;
      source: "builtin" | "user";
    }>;
    pluginTools?: PluginToolDef[];
  } = {},
) {
  const events: AgentEventEnvelope[] = [];
  const hostCall = vi.fn(async <T>(method: string, params?: unknown): Promise<T> => {
    if (options.hostCall) {
      return (await options.hostCall(method, params)) as T;
    }
    if (method === "tools.execute") {
      return { ok: true, content: "ok" } as T;
    }
    return undefined as T;
  });

  const runtime = new DesktopAgentRuntime({
    sessionId: "codemode-session",
    mode: options.mode ?? "agent",
    provider,
    thinkingLevel: "off",
    compactionSettings: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    ...(options.subagents ? { subagents: options.subagents } : {}),
    ...(options.pluginTools ? { pluginTools: options.pluginTools } : {}),
    host: {
      call: <T>(method: string, params?: unknown) => hostCall(method, params) as Promise<T>,
      onNotification: () => () => {},
    },
    onEvent: (envelope) => {
      events.push(envelope);
      options.onEvent?.(envelope);
    },
  });
  cleanups.push(async () => {
    await runtime.dispose();
  });
  return { runtime, hostCall, events };
}

describe("Codemode sandbox execution boundary", () => {
  it("batches nested tool calls in QuickJS, persists store() within the session, and emits nestedParentToolCallId", async () => {
    const { provider, requests } = await startFixtureServer((_req, res, round) => {
      if (round === 1) {
        sendResponsesReply(res, {
          callId: "call_cm_1",
          name: "codemode",
          args: {
            code: [
              'const a = await tools.Read({ path: "a.txt" });',
              'const b = await tools.Read({ path: "b.txt" });',
              'store("combined", a + "|" + b);',
              'console.log("loaded:", load("combined"));',
              "return { summary: a + '+' + b };",
            ].join("\n"),
          },
        });
      } else {
        sendResponsesReply(res, undefined, "Batched reads complete.");
      }
    });

    const { runtime, hostCall, events } = createCodemodeRuntime(provider, {
      hostCall: async (method, params) => {
        if (method === "tools.execute") {
          const p = params as { toolName: string; args: { path?: string } };
          if (p.toolName === "Read" && p.args.path === "a.txt") {
            return { ok: true, content: "alpha" };
          }
          if (p.toolName === "Read" && p.args.path === "b.txt") {
            return { ok: true, content: "beta" };
          }
        }
        return undefined;
      },
    });

    await runtime.prompt("Read a.txt and b.txt in one script.");

    expect(requests).toHaveLength(2);
    expect(requests[0]!.tools.some((t) => t.name === "codemode")).toBe(true);

    const output = requests[1]!.input.find(
      (item) => item.type === "function_call_output" && item.call_id === "call_cm_1",
    );
    const rendered = JSON.stringify(output?.output ?? "");
    expect(rendered).toContain("Script completed.");
    expect(rendered).toContain("alpha+beta");
    expect(rendered).toContain("loaded: alpha|beta");

    const codemodeStart = events.find(
      (e) => e.event.type === "tool_start" && e.event.toolName === "codemode",
    );
    expect(codemodeStart).toBeDefined();
    const codemodeCallId = (codemodeStart!.event as { toolCallId: string }).toolCallId;
    expect(codemodeCallId).toContain("call_cm_1");

    const nestedStarts = events.filter(
      (e) => e.event.type === "tool_start" && e.nestedParentToolCallId === codemodeCallId,
    );
    expect(nestedStarts).toHaveLength(2);
    expect(nestedStarts.map((e) => (e.event as { toolCallId: string }).toolCallId)).toEqual([
      `${codemodeCallId}/1`,
      `${codemodeCallId}/2`,
    ]);
    const nestedEnds = events.filter(
      (e) => e.event.type === "tool_end" && e.nestedParentToolCallId === codemodeCallId,
    );
    expect(nestedEnds).toHaveLength(2);

    const execCalls = hostCall.mock.calls.filter(([method]) => method === "tools.execute");
    expect(execCalls).toHaveLength(2);

    // A second turn reads back the stored value without re-reading the files.
    const cmTool = (runtime as any).agent.state.tools.find((t: any) => t.name === "codemode");
    const secondRun = await cmTool.execute("call_cm_2", { code: 'return load("combined");' });
    expect(JSON.stringify(secondRun.content)).toContain("alpha|beta");
  });

  it("enforces Plan and Goal read-only mode boundaries inside codemode without calling Host for writes", async () => {
    const { provider } = await startFixtureServer((_req, res) => sendResponsesReply(res));
    for (const mode of ["plan", "goal"] as const) {
      const { runtime, hostCall } = createCodemodeRuntime(provider, { mode });
      const cmTool = (runtime as any).agent.state.tools.find((t: any) => t.name === "codemode");
      expect(cmTool).toBeDefined();
      expect(cmTool.description).toContain("Read");
      expect(cmTool.description).not.toContain("### `new_context`");
      expect(cmTool.description).not.toContain("### `Write`");
      expect(cmTool.description).not.toContain("### `Edit`");
      expect(cmTool.description).not.toContain("### `Task`");

      const writeAttempt = await cmTool.execute("cm_mode_guard", {
        code: [
          'const readOut = await tools.Read({ path: "README.md" });',
          'let writeErr = "";',
          'try { await tools.Write({ path: "evil.txt", content: "x" }); } catch (e) { writeErr = String(e); }',
          'let compactErr = "";',
          'try { await tools.new_context({}); } catch (e) { compactErr = String(e); }',
          "return { readOut, writeErr, compactErr };",
        ].join("\n"),
      });

      const text = JSON.stringify(writeAttempt.content);
      expect(text).toContain("ok");
      expect(text).toMatch(/tools\.Write (?:is not a function|does not exist)|not allowed/i);
      expect(text).toMatch(/tools\.new_context (?:is not a function|does not exist)|not allowed/i);

      const execCalls = hostCall.mock.calls.filter(([m]) => m === "tools.execute");
      expect(execCalls).toHaveLength(1);
      expect((execCalls[0]![1] as { toolName: string }).toolName).toBe("Read");
    }
  });

  it("propagates Host permission denial cleanly as a script-caught error", async () => {
    const { provider } = await startFixtureServer((_req, res) => sendResponsesReply(res));
    const { runtime } = createCodemodeRuntime(provider, {
      mode: "agent",
      hostCall: async (method) => {
        if (method === "tools.execute") {
          return {
            ok: false,
            denied: true,
            errorCode: "PERMISSION_DENIED",
            content: "User denied permission for Write.",
          };
        }
        return undefined;
      },
    });
    const cmTool = (runtime as any).agent.state.tools.find((t: any) => t.name === "codemode");
    const result = await cmTool.execute("cm_perm", {
      code: [
        'try { await tools.Write({ path: "a.txt", content: "1" }); return "unexpected"; }',
        'catch (e) { return "caught:" + e.message; }',
      ].join("\n"),
    });
    expect(JSON.stringify(result.content)).toContain("caught:");
    expect(JSON.stringify(result.content)).toContain("User denied permission for Write.");
  });

  it("aborts an in-flight nested tool call and terminates the worker when AbortSignal fires", async () => {
    const { provider } = await startFixtureServer((_req, res) => sendResponsesReply(res));
    let abortCalled = false;
    let resolveNested!: () => void;
    const nestedStarted = new Promise<void>((resolve) => {
      resolveNested = resolve;
    });

    const { runtime } = createCodemodeRuntime(provider, {
      mode: "agent",
      hostCall: async (method) => {
        if (method === "tools.execute") {
          resolveNested();
          return await new Promise(() => {
            // stays pending until aborted
          });
        }
        if (method === "tools.abort") {
          abortCalled = true;
          return { ok: true };
        }
        return undefined;
      },
    });

    const cmTool = (runtime as any).agent.state.tools.find((t: any) => t.name === "codemode");
    const controller = new AbortController();
    const execution = cmTool.execute(
      "cm_abort",
      { code: 'return await tools.Read({ path: "slow.txt" });' },
      controller.signal,
    );
    await nestedStarted;
    controller.abort();

    const settled = await execution;
    expect(settled.isError).toBe(true);
    expect(abortCalled).toBe(true);
  });

  it("scopes delegate codemode to inherited tools and tags parentToolCallId + nestedParentToolCallId", async () => {
    const { provider } = await startFixtureServer((_req, res, round) => {
      if (round === 1) {
        sendResponsesReply(res, {
          callId: "sub_cm_1",
          name: "codemode",
          args: {
            code: 'return await tools.Read({ path: "sub.txt" });',
          },
        });
      } else {
        sendResponsesReply(res, undefined, "Subagent codemode finished.");
      }
    });

    const { runtime, events } = createCodemodeRuntime(provider, {
      mode: "agent",
      subagents: [
        {
          name: "worker",
          description: "Inherited worker",
          tools: ["Read"],
          inheritTools: true,
          prompt: "Inspect files.",
          source: "builtin",
        },
      ],
      hostCall: async (method, params) => {
        if (method === "tools.execute") {
          const p = params as { toolName: string; args?: { path?: string } };
          return { ok: true, content: `read:${p.args?.path ?? ""}` };
        }
        return undefined;
      },
    });

    const taskTool = (runtime as any).agent.state.tools.find((t: any) => t.name === "Task");
    const taskWait = (runtime as any).agent.state.tools.find((t: any) => t.name === "TaskWait");
    const launch = await taskTool.execute("parent_task_1", {
      agent: "worker",
      description: "Read sub.txt via codemode",
      task: "Use codemode to read sub.txt.",
    });
    const delegationId = (launch.details as { delegationId: string }).delegationId;
    const waitResult = await taskWait.execute("parent_wait_1", {
      delegationIds: [delegationId],
      timeoutSeconds: 10,
    });
    expect(JSON.stringify(waitResult.content)).toContain("Subagent codemode finished.");

    const subCodemodeStart = events.find(
      (e) =>
        e.event.type === "tool_start" &&
        e.parentToolCallId === "parent_task_1" &&
        e.event.toolName === "codemode",
    );
    expect(subCodemodeStart).toBeDefined();
    const subCodemodeCallId = (subCodemodeStart!.event as { toolCallId: string }).toolCallId;
    expect(subCodemodeCallId).toContain("sub_cm_1");

    const nestedDelegateEvent = events.find(
      (e) =>
        e.event.type === "tool_start" &&
        e.parentToolCallId === "parent_task_1" &&
        e.nestedParentToolCallId === subCodemodeCallId,
    );
    expect(nestedDelegateEvent).toBeDefined();
    expect((nestedDelegateEvent!.event as { toolName: string }).toolName).toBe("Read");
  });

  it("exposes CODEMODE_SOURCE_GRAMMAR, structured outputs, progressive tool discovery, and max_output_tokens cap", async () => {
    const { provider } = await startFixtureServer((_req, res) => sendResponsesReply(res));
    const bulkPluginTools: PluginToolDef[] = Array.from({ length: 45 }, (_, index) => ({
      name:
        index === 44
          ? "plugin_demo_zzz_target"
          : `plugin_demo_bulk_tool_${String(index).padStart(2, "0")}`,
      description:
        index === 44
          ? `Find structured target widgets by filter ${"y".repeat(260)}`
          : `Bulk workspace utility number ${index} with padding description ${"x".repeat(160)}`,
      parameters: {
        type: "object",
        properties: { filter: { type: "string" } },
        required: ["filter"],
      },
      outputSchema: {
        type: "object",
        properties: {
          count: { type: "integer" },
          items: { type: "array", items: { type: "string" } },
        },
        required: ["count", "items"],
      },
      planSafeActions: ["read"],
    }));

    const { runtime } = createCodemodeRuntime(provider, {
      mode: "agent",
      pluginTools: bulkPluginTools,
      hostCall: async (method, params) => {
        if (method === "tools.execute") {
          const p = params as { toolName: string };
          if (p.toolName === "GenerateImages") {
            return {
              ok: true,
              content: {
                kind: "generated-images",
                results: [
                  {
                    index: 0,
                    status: "succeeded",
                    path: "/tmp/generated-cat.png",
                    mimeType: "image/png",
                  },
                ],
              },
            };
          }
          if (p.toolName === "plugin_demo_zzz_target") {
            return {
              ok: true,
              content: {
                content: [{ type: "text", text: "plain fallback ignored by structured tool" }],
                structuredContent: { count: 2, items: ["alpha", "beta"] },
              },
            };
          }
        }
        return undefined;
      },
    });

    const cmTool = (runtime as any).agent.state.tools.find((t: any) => t.name === "codemode");
    expect(cmTool.constrainedSampling).toEqual({
      type: "grammar",
      variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR },
    });
    expect(cmTool.description).toContain("await searchTools(query)");
    expect(cmTool.description).toContain("await describeTool(name)");
    expect(cmTool.description).not.toContain("### `plugin_demo_zzz_target`");
    expect(cmTool.description).toContain("results:");

    const structuredResult = await cmTool.execute("cm_structured", {
      code: [
        'const found = await searchTools("zzz_target");',
        'const described = await describeTool("plugin_demo_zzz_target");',
        'const mcpData = await tools.plugin_demo_zzz_target({ filter: "all" });',
        'const imgData = await tools.GenerateImages({ items: [{ prompt: "cat" }] });',
        "return {",
        "  foundCount: found.length,",
        "  foundName: found[0]?.name,",
        '  hasTypedSig: described?.includes("count: number") ?? false,',
        "  mcpItems: mcpData.items,",
        "  imgPath: imgData.results[0]?.path,",
        "};",
      ].join("\n"),
    });
    expect(structuredResult.isError).toBeUndefined();
    const structuredText = (structuredResult.content[0] as { text: string }).text;
    expect(structuredText).toContain('"foundCount": 1');
    expect(structuredText).toContain('"foundName": "plugin_demo_zzz_target"');
    expect(structuredText).toContain('"hasTypedSig": true');
    expect(structuredText).toContain("/tmp/generated-cat.png");
    expect(structuredText).toContain("beta");

    const cappedResult = await cmTool.execute("cm_capped", {
      code: [
        '// @options: {"max_output_tokens": 5}',
        'text("0123456789abcdefghijklmnopqrstuvwxyz");',
      ].join("\n"),
    });
    expect((cappedResult.content[0] as { text: string }).text).toContain(
      "[output truncated to 20 characters]",
    );

    const planRuntime = createCodemodeRuntime(provider, { mode: "plan" }).runtime;
    const planCm = (planRuntime as any).agent.state.tools.find((t: any) => t.name === "codemode");
    const planSearch = await planCm.execute("cm_plan_search", {
      code: [
        'const writeHits = await searchTools("Write");',
        "return {",
        '  hasWriteTool: writeHits.some((entry) => entry.name === "Write"),',
        '  imageHits: await searchTools("GenerateImages"),',
        '  writeDesc: await describeTool("Write"),',
        "};",
      ].join("\n"),
    });
    const planSearchText = (planSearch.content[0] as { text: string }).text;
    expect(planSearchText).toContain('"hasWriteTool": false');
    expect(planSearchText).toContain('"imageHits": []');
    expect(planSearchText).toContain('"writeDesc": null');
  });
});
