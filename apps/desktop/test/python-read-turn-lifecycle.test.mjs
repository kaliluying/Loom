import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PythonReadTurn } = await import("../electron/main/python-read-turn.ts");

function makeReadTurn(agent, events, started, ended) {
  return new PythonReadTurn({
    client: {
      getSession: async () => ({ projectRoot: "/project" }),
    },
    emit: (event) => events.push(event),
    onTurnStarted: (sessionId, turnId) => started.push({ sessionId, turnId }),
    onTurnEnded: (sessionId, turnId) => ended.push({ sessionId, turnId }),
    agent,
  });
}

const prompt = {
  sessionId: "session-1",
  content: "hello",
};

test("Python Host registers the Main turn before publishing terminal events", async () => {
  const events = [];
  const started = [];
  const ended = [];
  const agent = {
    runTurn: async (input) => {
      input.onAccepted({ turnId: "turn-1" });
      return {
        admission: { turnId: "turn-1" },
        result: {
          messagesJson: [
            JSON.stringify({
              id: "assistant-1",
              role: "assistant",
              content: "done",
              status: "complete",
            }),
          ],
        },
      };
    },
    dispose: async () => {},
  };

  const readTurn = makeReadTurn(agent, events, started, ended);
  const result = await readTurn.prompt(prompt);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(result, { accepted: true, turnId: "turn-1" });
  assert.deepEqual(started, [{ sessionId: "session-1", turnId: "turn-1" }]);
  assert.equal(events.at(-1).event.type, "agent_end");
  assert.equal(events.at(-1).turnId, "turn-1");
  assert.deepEqual(ended, [{ sessionId: "session-1", turnId: "turn-1" }]);
});

test("Python Host preserves the accepted turn identity when the turn fails", async () => {
  const events = [];
  const started = [];
  const ended = [];
  const agent = {
    runTurn: async (input) => {
      input.onAccepted({ turnId: "turn-2" });
      throw new Error("provider failed");
    },
    dispose: async () => {},
  };

  const readTurn = makeReadTurn(agent, events, started, ended);
  const result = await readTurn.prompt(prompt);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(result, { accepted: true, turnId: "turn-2" });
  assert.deepEqual(started, [{ sessionId: "session-1", turnId: "turn-2" }]);
  assert.equal(events.at(-1).event.type, "error");
  assert.equal(events.at(-1).turnId, "turn-2");
  assert.deepEqual(ended, [{ sessionId: "session-1", turnId: "turn-2" }]);
});
