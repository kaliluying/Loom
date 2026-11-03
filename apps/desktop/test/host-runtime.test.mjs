import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const processSource = await readFile(
  new URL("../electron/main/python-host-process.ts", import.meta.url),
  "utf8",
);
const serverSource = await readFile(
  new URL("../../python-host/pi_host/server.py", import.meta.url),
  "utf8",
);

test("Python Host receives its authentication token through private stdin", () => {
  assert.match(processSource, /stdio: \["pipe", "ignore", "pipe"\]/);
  assert.match(processSource, /child\.stdin\.write\(`\$\{authToken\}\\n`\)/);
  assert.match(serverSource, /x-pi-host-token/);
  assert.match(serverSource, /StatusCode\.UNAUTHENTICATED/);
});

test("Python Host rejects unsupported principals and protocol versions", () => {
  assert.match(serverSource, /unsupported protocol version/);
  assert.match(serverSource, /unsupported client principal/);
});
