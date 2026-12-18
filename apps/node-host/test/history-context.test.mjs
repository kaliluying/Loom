import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { AgentSidecar } from '@loom/host-runtime';
import { PythonHostBridge } from '../../desktop/electron/main/python-host-bridge.ts';
import { PythonHostClient } from '../../desktop/electron/main/python-host-client.ts';
import { PythonHostAgent } from '../../desktop/electron/main/python-host-agent.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const PROTO = join(ROOT, 'packages/host-protocol/proto/agent_host/v1/host.proto');

async function startHost(dir, engine = 'node') {
  const socketPath = join(dir, 'host.sock');
  const dbPath = join(dir, 'host.sqlite');
  const authToken = randomBytes(32).toString('hex');
  const python = engine === 'python';
  const child = spawn(python ? join(ROOT, 'apps/python-host/.venv/bin/python') : process.execPath,
    python ? ['-m', 'pi_host.server', '--socket', socketPath, '--db', dbPath] :
      [join(ROOT, 'apps/node-host/dist/cli.js'), '--socket', socketPath, '--db', dbPath, '--proto', PROTO],
    { cwd: python ? join(ROOT, 'apps/python-host') : ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try { await exited; } finally { clearTimeout(timer); }
  };
  child.stdin.end(authToken + '\n');
  let client;
  try {
    await new Promise((ready, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error('Host readiness timeout: ' + stderr)), 10000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('READY')) { clearTimeout(timer); ready(); }
      });
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      exited.then(() => { clearTimeout(timer); reject(new Error('Host exited: ' + stderr)); });
    });
    client = new PythonHostClient({ socketPath, authToken, protoPath: PROTO });
    await client.connect();
    const bridge = new PythonHostBridge(dir, client, { onExit: () => () => {} });
    return { client, bridge, dbPath, async stop() { await bridge.dispose(); client.close(); await stop(); } };
  } catch (error) { client?.close(); await stop(); throw error; }
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'nh-history-'));
  chmodSync(dir, 0o700);
  return dir;
}

const messages = [
  { id: 'u1', role: 'user', content: 'old question' },
  { id: 'a1', role: 'assistant', content: 'old answer' },
  { id: 'u2', role: 'user', content: 'tail question' },
  { id: 'a2', role: 'assistant', content: 'tail answer' },
];

test('Main bridge imports and forks histories through a real Node Host process', async () => {
  const dir = tempDir();
  const host = await startHost(dir);
  try {
    assert.deepEqual(await host.bridge.call('session.import', { session: { id: 'source' }, messages }),
      { ok: true, imported: true, skipped: false });
    const fork = await host.bridge.call('session.fork', { id: 'source', throughMessageId: 'a1' });
    assert.deepEqual(fork.session.messages.map(({ role, content }) => ({ role, content })),
      messages.slice(0, 2).map(({ role, content }) => ({ role, content })));
    assert.ok(fork.session.messages.every((message, index) => message.id !== messages[index].id));
  } finally { await host.stop(); }
});

test('history revisions, replacement and truncation remain isolated after restart', async () => {
  const dir = tempDir();
  let host = await startHost(dir);
  let forkId = '';
  try {
    await host.bridge.call('session.import', { session: { id: 'source' }, messages });
    const fork = await host.bridge.call('session.fork', { id: 'source', throughMessageId: 'a1' });
    forkId = fork.session.id;
    const edited = [
      { id: 'fu', role: 'user', content: 'fork edit' },
      { id: 'fa', role: 'assistant', content: 'fork response' },
    ];
    await host.bridge.call('session.replaceMessages', { sessionId: forkId, messages: edited });
    await host.bridge.call('session.saveRevision', { sessionId: 'source', rootUserId: 'u1', messages, makeActive: true });
    await host.bridge.call('session.saveRevision', { sessionId: 'source', rootUserId: 'u1', messages: [messages[0], { id: 'alt', role: 'assistant', content: 'alternate' }], makeActive: true });
    await host.bridge.call('session.activateRevision', { sessionId: 'source', rootUserId: 'u1', revisionIndex: 1 });
    const truncated = await host.bridge.call('session.truncateFrom', { sessionId: 'source', fromMessageId: 'u2' });
    assert.deepEqual(truncated, { ok: true, keptCount: 2, discardedCount: 2, abortedTurnId: null,
      revision: { rootUserId: 'u2', revisionCount: 2, activeRevision: 2 } });
  } finally { await host.stop(); }

  host = await startHost(dir);
  try {
    const source = await host.client.getSession('source');
    assert.deepEqual(source.messagesJson.map(JSON.parse), messages.slice(0, 2));
    assert.deepEqual((await host.client.getSession(forkId)).messagesJson.map(JSON.parse), [
      { id: 'fu', role: 'user', content: 'fork edit' },
      { id: 'fa', role: 'assistant', content: 'fork response' },
    ]);
    const revisions = await host.bridge.call('session.listRevisions', { sessionId: 'source', rootUserId: 'u1' });
    assert.deepEqual(revisions.revisions.map(({ revision_index, is_active, message_count }) => ({ revision_index, is_active, message_count })), [
      { revision_index: 1, is_active: 1, message_count: 4 },
      { revision_index: 2, is_active: 0, message_count: 4 },
    ]);
  } finally { await host.stop(); }
});

test('revision activation keeps the current branch snapshot and restores it after switching', async () => {
  const host = await startHost(tempDir());
  const sessionId = 'revision-branches';
  const current = [...messages, { id: 'u3', role: 'user', content: 'new turn' }, { id: 'a3', role: 'assistant', content: 'new answer' }];
  try {
    await host.bridge.call('session.import', { session: { id: sessionId }, messages });
    await host.bridge.call('session.saveRevision', { sessionId, rootUserId: 'u1', messages, makeActive: true });
    const turn = await host.client.beginTurn(sessionId, 1);
    for (const message of current.slice(messages.length)) {
      await host.client.appendMessage({ sessionId, turnId: turn.turnId, message });
    }
    await host.bridge.call('session.endTurn', { turnId: turn.turnId, status: 'completed' });
    await host.bridge.call('session.activateRevision', { sessionId, rootUserId: 'u1', revisionIndex: 1 });
    assert.deepEqual((await host.client.getSession(sessionId)).messagesJson.map(JSON.parse), current);

    const alternative = [messages[0], { id: 'alternate', role: 'assistant', content: 'alternate answer' }];
    await host.bridge.call('session.saveRevision', { sessionId, rootUserId: 'u1', messages: alternative });
    await host.bridge.call('session.activateRevision', { sessionId, rootUserId: 'u1', revisionIndex: 2 });
    assert.deepEqual((await host.client.getSession(sessionId)).messagesJson.map(JSON.parse), alternative);
    await host.bridge.call('session.activateRevision', { sessionId, rootUserId: 'u1', revisionIndex: 1 });
    assert.deepEqual((await host.client.getSession(sessionId)).messagesJson.map(JSON.parse), current);
    const revisions = await host.bridge.call('session.listRevisions', { sessionId, rootUserId: 'u1' });
    assert.deepEqual(revisions.revisions.map(({ revision_index, is_active, message_count }) => ({ revision_index, is_active, message_count })), [
      { revision_index: 1, is_active: 1, message_count: current.length },
      { revision_index: 2, is_active: 0, message_count: alternative.length },
    ]);
  } finally { await host.stop(); }
});

test('truncate rolls back turn, child task, revision, compaction and inflight state together', async () => {
  const dir = tempDir();
  const host = await startHost(dir);
  try {
    await host.bridge.call('session.import', { session: { id: 'atomic-history' }, messages });
    const turn = await host.client.beginTurn('atomic-history', 1);
    const taskId = 'history-child';
    await host.client.saveInflightMessage({ sessionId: 'atomic-history', turnId: turn.turnId,
      message: { id: 'partial', role: 'assistant', content: 'partial', status: 'streaming' } });
    await host.client.appendCompaction('atomic-history', {
      id: 'truncate-compaction', summary: 'tail', throughMessageId: 'a2', tokensBefore: 10,
    });
    const before = await host.client.getSession('atomic-history');
    const beforeSnapshot = await host.client.getSnapshot('atomic-history', 0);
    const db = new DatabaseSync(host.dbPath);
    try {
      db.prepare(`INSERT INTO tasks(id, session_id, turn_id, parent_tool_call_id, runtime_generation, owner, lease_token, lease_expires_at_ms, status)
        VALUES (?, 'atomic-history', ?, 'tool-call', 1, 'agent-runtime', 'history-task-lease', ?, 'running')`)
        .run(taskId, turn.turnId, Date.now() + 60_000);
      db.exec("CREATE TRIGGER reject_history_compaction_delete BEFORE DELETE ON session_compactions BEGIN SELECT RAISE(ABORT, 'fixture persistence failure'); END");
    } finally { db.close(); }

    await assert.rejects(host.bridge.call('session.truncateFrom', { sessionId: 'atomic-history', fromMessageId: 'u2' }), /fixture persistence failure/);
    assert.deepEqual((await host.client.getSession('atomic-history')).messagesJson, before.messagesJson);
    assert.equal((await host.client.getTurn(turn.turnId)).status, 'running');
    const snapshot = await host.client.getSnapshot('atomic-history', 0);
    assert.equal(snapshot.events.length, beforeSnapshot.events.length);
    const verify = new DatabaseSync(host.dbPath, { readOnly: true });
    try {
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM message_revisions WHERE session_id = 'atomic-history'").get().n, 0);
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM session_compactions WHERE session_id = 'atomic-history'").get().n, 1);
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM kv WHERE ns = 'session_inflight' AND key = 'atomic-history'").get().n, 1);
      assert.equal(verify.prepare("SELECT status FROM tasks WHERE id = 'history-child'").get().status, 'running');
    } finally { verify.close(); }

    const writable = new DatabaseSync(host.dbPath);
    try { writable.exec('DROP TRIGGER reject_history_compaction_delete'); } finally { writable.close(); }
    const result = await host.bridge.call('session.truncateFrom', { sessionId: 'atomic-history', fromMessageId: 'u2' });
    assert.equal(result.abortedTurnId, turn.turnId);
    assert.equal((await host.client.getTurn(turn.turnId)).status, 'aborted');
    const verifyTask = new DatabaseSync(host.dbPath, { readOnly: true });
    try { assert.equal(verifyTask.prepare("SELECT status FROM tasks WHERE id = 'history-child'").get().status, 'cancelled'); }
    finally { verifyTask.close(); }
    const settled = await host.client.getSnapshot('atomic-history', 0);
    assert.ok(settled.events.some((event) => event.type === 'task.cancelled'));
    assert.ok(settled.events.some((event) => event.type === 'turn.cancelled'));
  } finally { await host.stop(); }
});

test('compaction survives reopen and supports idempotent retry and context readers', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    let host = await startHost(dir, engine);
    const compaction = { id: 'c1', summary: 'earlier discussion', throughMessageId: 'a1', tokensBefore: 40,
      firstKeptMessageId: 'u2', retainedTail: [messages[2], messages[3]], usage: { inputTokens: 30 },
      providerId: 'offline', modelId: 'fixture' };
    let first;
    try {
      await host.bridge.call('session.import', { session: { id: 'compact' }, messages });
      first = await host.client.appendCompaction('compact', compaction, 'compact-key');
      assert.deepEqual(await host.client.appendCompaction('compact', compaction, 'compact-key'), first, engine);
      await assert.rejects(host.client.appendCompaction('compact', { ...compaction, summary: 'conflict' }, 'compact-key'),
        (error) => error.code === 6 && error.details === 'IDEMPOTENCY_CONFLICT', engine);
      await assert.rejects(host.client.appendCompaction('compact', compaction, 'different-key'),
        (error) => error.code === 6 && error.details === 'compaction already exists', engine);
    } finally { await host.stop(); }
    host = await startHost(dir, engine);
    try {
      assert.deepEqual(await host.client.appendCompaction('compact', compaction, 'compact-key'), first, engine);
      const runtime = await host.client.getSession('compact');
      assert.deepEqual(runtime.messagesJson.map(JSON.parse), messages);
      assert.equal(JSON.parse(runtime.compactionsJson[0]).retainedTail.length, 2);
      const display = await host.client.getSession('compact', { messageLimit: 100 });
      assert.equal(JSON.parse(display.compactionsJson[0]).summary, 'earlier discussion');
      assert.equal(Object.hasOwn(JSON.parse(display.compactionsJson[0]), 'retainedTail'), false);
      const context = await host.bridge.call('search.context', { sessionId: 'compact', messageId: 'u2', query: 'tail' });
      assert.equal(context.nextMatchId, 'a2');
      const usage = await host.bridge.call('stats.getTokenUsageHistory', { bucket: 'day' });
      assert.equal(usage.totals.turnCount, 1);
      assert.equal(usage.totals.inputTokens, 0);
    } finally { await host.stop(); }
  }
});

test('compaction validation rejects malformed fields consistently on both Hosts', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    const host = await startHost(dir, engine);
    const base = { summary: 'summary', throughMessageId: 'a1', tokensBefore: 10 };
    const invalid = [
      { ...base, id: 'fractional-tokens', tokensBefore: 1.5 },
      { ...base, id: 'boolean-tokens', tokensBefore: true },
      { ...base, id: 'oversized-tokens', tokensBefore: Number.MAX_SAFE_INTEGER + 1 },
      { ...base, id: 7 },
      { ...base, id: 'wrong-tail-type', retainedTail: { role: 'user' } },
      { ...base, id: 'wrong-created-at', createdAtMs: true },
    ];
    try {
      await host.bridge.call('session.import', { session: { id: 'compaction-validation' }, messages });
      for (const compaction of invalid) {
        await assert.rejects(
          host.client.appendCompaction('compaction-validation', compaction),
          (error) => error.code === 3,
          engine + ': ' + compaction.id,
        );
      }
      const db = new DatabaseSync(host.dbPath, { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_compactions').get().n, 0, engine);
      } finally { db.close(); }
    } finally { await host.stop(); }
  }
});

test('history import and revision snapshots reject ambiguous histories on both Hosts', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    const host = await startHost(dir, engine);
    try {
      await assert.rejects(host.bridge.call('session.import', {
        session: { id: 'duplicate-import' },
        messages: [messages[0], { ...messages[0], content: 'duplicate id' }],
      }), (error) => error.code === 3, engine);
      await assert.rejects(host.client.getSession('duplicate-import'));
      await host.bridge.call('session.import', { session: { id: 'revision-validation' }, messages });
      await host.bridge.call('session.saveRevision', {
        sessionId: 'revision-validation', rootUserId: 'u1', messages, makeActive: true,
      });
      for (const snapshot of [[], [{ id: 'other-root', role: 'user', content: 'other branch' }]]) {
        await assert.rejects(host.bridge.call('session.saveRevision', {
          sessionId: 'revision-validation', rootUserId: 'u1', messages: snapshot,
        }), (error) => error.code === 3, engine);
      }

      const db = new DatabaseSync(host.dbPath);
      try {
        db.prepare('INSERT INTO message_revisions(id, session_id, root_user_id, revision_index, is_active, messages_json, message_count, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
          .run('invalid-revision', 'revision-validation', 'u1', 99,
            JSON.stringify([{ id: 'other-root', role: 'user', content: 'invalid branch' }]), 1, Date.now());
      } finally { db.close(); }

      const before = await host.client.getSession('revision-validation');
      await assert.rejects(host.bridge.call('session.activateRevision', {
        sessionId: 'revision-validation', rootUserId: 'u1', revisionIndex: 99,
      }), (error) => error.code === 3, engine);
      const after = await host.client.getSession('revision-validation');
      const revisions = await host.bridge.call('session.listRevisions', {
        sessionId: 'revision-validation', rootUserId: 'u1',
      });
      assert.deepEqual(after.messagesJson, before.messagesJson, engine);
      assert.deepEqual(revisions.revisions.map(({ revision_index, is_active }) => [revision_index, is_active]), [
        [1, 1], [99, 0],
      ], engine);
    } finally { await host.stop(); }
  }
});

test('invalid import and failed fork leave no partial sessions', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    const host = await startHost(dir, engine);
    try {
      await assert.rejects(host.bridge.call('session.import', { session: { id: 'bad-import', createdAt: '2025-02-30T00:00:00Z' }, messages }));
      await assert.rejects(host.client.getSession('bad-import'));
      await host.bridge.call('session.import', { session: { id: 'source' }, messages });
      await assert.rejects(host.bridge.call('session.fork', { id: 'source', throughMessageId: 'missing' }));
      const db = new DatabaseSync(host.dbPath, { readOnly: true });
      try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE title LIKE 'Fork of %'").get().n, 0); }
      finally { db.close(); }
    } finally { await host.stop(); }
  }
});

test('truncate atomically aborts an active turn, records its event and clears inflight state', async () => {
  const dir = tempDir();
  const host = await startHost(dir);
  try {
    await host.bridge.call('session.import', { session: { id: 'active' }, messages });
    const { turnId } = await host.bridge.call('session.beginTurn', { sessionId: 'active' });
    await host.client.saveInflightMessage({ sessionId: 'active', turnId,
      message: { id: 'streaming', role: 'assistant', content: 'partial', status: 'streaming' } });
    const result = await host.bridge.call('session.truncateFrom', { sessionId: 'active', fromMessageId: 'u2' });
    assert.equal(result.abortedTurnId, turnId);
    assert.equal((await host.client.getTurn(turnId)).status, 'aborted');
    const snapshot = await host.client.getSnapshot('active');
    assert.ok(snapshot.events.some((event) => event.type === 'turn.cancelled' && event.sessionId === 'active'));
    const db = new DatabaseSync(host.dbPath, { readOnly: true });
    try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM kv WHERE ns = 'session_inflight' AND key = 'active'").get().n, 0); }
    finally { db.close(); }
  } finally { await host.stop(); }
});

test('forks remap message and tool-call IDs, trim checkpoints, inherit configuration, and fence unsafe prefixes', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    const host = await startHost(dir, engine);
    const sourceMessages = [
      { id: 'fork-user', role: 'user', content: 'read this' },
      { id: 'fork-call', role: 'assistant', status: 'complete', content: [
        { type: 'toolCall', id: 'fork-tool-call', name: 'Read', arguments: { path: 'README.md' } },
      ] },
      { id: 'fork-tool-result', role: 'tool', status: 'complete', toolCallId: 'fork-tool-call',
        toolName: 'Read', content: [{ type: 'text', text: 'read result' }] },
      { id: 'fork-answer', role: 'assistant', status: 'complete', content: 'answer' },
      { id: 'fork-later-user', role: 'user', content: 'later turn' },
    ];
    const assertConflict = (promise) => assert.rejects(promise, (error) =>
      error.code === 10 && error.details === 'CONFLICT');
    try {
      await host.bridge.call('session.import', {
        session: { id: 'fork-source', title: 'Fork source', mode: 'plan', permissionMode: 'ask' },
        messages: sourceMessages,
      });
      await host.bridge.call('session.configure', {
        id: 'fork-source', providerId: 'fixture-provider', modelId: 'fixture-model',
        thinkingLevel: 'high', fastMode: true,
      });
      await host.client.appendCompaction('fork-source', {
        id: 'fork-compaction', summary: 'earlier context', throughMessageId: 'fork-answer',
        firstKeptMessageId: 'fork-later-user', tokensBefore: 24,
        retainedTail: [sourceMessages[4]],
      });

      const prefixFork = await host.bridge.call('session.fork', {
        id: 'fork-source', throughMessageId: 'fork-answer',
      });
      assert.deepEqual(prefixFork.session.messages.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant']);
      assert.ok(prefixFork.session.messages.every((message, index) => message.id !== sourceMessages[index].id), engine);
      const childCallId = prefixFork.session.messages[1].content[0].id;
      assert.notEqual(childCallId, 'fork-tool-call');
      assert.equal(prefixFork.session.messages[2].toolCallId, childCallId);

      const childRecord = await host.client.getSession(prefixFork.session.id);
      assert.equal(childRecord.mode, 'plan');
      assert.equal(childRecord.permissionMode, 'ask');
      assert.deepEqual(JSON.parse(childRecord.configurationJson), {
        providerId: 'fixture-provider', modelId: 'fixture-model', thinkingLevel: 'high', fastMode: true,
      });
      const checkpoint = JSON.parse(childRecord.compactionsJson[0]);
      assert.notEqual(checkpoint.id, 'fork-compaction');
      assert.equal(checkpoint.throughMessageId, prefixFork.session.messages[3].id);
      assert.equal(checkpoint.firstKeptMessageId, undefined);
      assert.deepEqual(checkpoint.retainedTail, []);

      const running = await host.client.beginTurn('fork-source', 1);
      await host.client.appendMessage({ sessionId: 'fork-source', turnId: running.turnId,
        message: { id: 'running-user', role: 'user', content: 'new turn', status: 'complete' } });
      const runningPrefix = await host.bridge.call('session.fork', {
        id: 'fork-source', throughMessageId: 'fork-answer',
      });
      assert.equal(runningPrefix.session.messages.length, 4);
      await host.client.appendMessage({ sessionId: 'fork-source', turnId: running.turnId,
        message: { id: 'running-assistant', role: 'assistant', content: 'partial', status: 'streaming' } });

      await assertConflict(host.bridge.call('session.fork', { id: 'fork-source' }));
      await assertConflict(host.bridge.call('session.fork', { id: 'fork-source', throughMessageId: 'fork-later-user' }));
      await assertConflict(host.bridge.call('session.fork', { id: 'fork-source', throughMessageId: 'fork-tool-result' }));
      await assertConflict(host.bridge.call('session.fork', { id: 'fork-source', throughMessageId: 'running-assistant' }));

      const queuedPrompt = await host.client.createSession('', 'Pending prompt');
      await host.bridge.call('session.queuePush', { sessionId: queuedPrompt.id, content: 'pending input' });
      await assertConflict(host.bridge.call('session.fork', { id: queuedPrompt.id }));
      const queuedTurn = await host.client.createSession('', 'Queued turn');
      await host.client.enqueueTurn(queuedTurn.id, 1, 'electron-main');
      await assertConflict(host.bridge.call('session.fork', { id: queuedTurn.id }));

      const db = new DatabaseSync(host.dbPath, { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE title LIKE 'Fork of %'").get().n, 2);
      } finally { db.close(); }
    } finally { await host.stop(); }
  }
});

test('imports reject duplicate message IDs and revisions require their root on both snapshots', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    const host = await startHost(dir, engine);
    try {
      await assert.rejects(host.bridge.call('session.import', {
        session: { id: 'duplicate-import' },
        messages: [{ id: 'same-id', role: 'user', content: 'first' }, { id: 'same-id', role: 'assistant', content: 'second' }],
      }), (error) => error.code === 3);
      await assert.rejects(host.client.getSession('duplicate-import'), (error) => error.code === 5);

      await host.bridge.call('session.import', { session: { id: 'revision-source' }, messages });
      await assert.rejects(host.bridge.call('session.saveRevision', {
        sessionId: 'revision-source', rootUserId: 'missing-root', messages,
      }), (error) => error.code === 3);
      await host.bridge.call('session.saveRevision', {
        sessionId: 'revision-source', rootUserId: 'u1', messages, makeActive: true,
      });

      await host.bridge.call('session.import', { session: { id: 'revision-target' }, messages });
      await host.bridge.call('session.saveRevision', {
        sessionId: 'revision-target', rootUserId: 'u1', messages, makeActive: true,
      });
      const db = new DatabaseSync(host.dbPath);
      try {
        db.prepare("UPDATE message_revisions SET messages_json = '[]', message_count = 0 WHERE session_id = 'revision-target' AND root_user_id = 'u1' AND revision_index = 1").run();
      } finally { db.close(); }
      await assert.rejects(host.bridge.call('session.activateRevision', {
        sessionId: 'revision-target', rootUserId: 'u1', revisionIndex: 1,
      }), (error) => error.code === 3);
    } finally { await host.stop(); }
  }
});

async function historyContract(engine) {
  const dir = tempDir();
  const host = await startHost(dir, engine);
  try {
    const timestamp = '2025-01-15T12:34:56.789Z';
    await host.bridge.call('session.import', { session: { id: 'contract', title: 'Contract',
      createdAt: timestamp, updatedAt: timestamp }, messages });
    const fork = await host.bridge.call('session.fork', { id: 'contract', throughMessageId: 'a1' });
    await host.bridge.call('session.saveRevision', { sessionId: 'contract', rootUserId: 'u1', messages, makeActive: true });
    const revisions = await host.bridge.call('session.listRevisions', { sessionId: 'contract', rootUserId: 'u1' });
    await host.bridge.call('session.activateRevision', { sessionId: 'contract', rootUserId: 'u1', revisionIndex: 1 });
    const replacement = [messages[0], { id: 'a1', role: 'assistant', content: 'changed answer' }, ...messages.slice(2)];
    await host.bridge.call('session.replaceMessages', { sessionId: 'contract', messages: replacement });
    const context = await host.bridge.call('search.context', { sessionId: 'contract', messageId: 'u2', query: 'tail' });
    const usage = await host.bridge.call('stats.getTokenUsageHistory', { bucket: 'day' });
    const db = new DatabaseSync(host.dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT MIN(updated_at_ms) AS timestamp FROM turns WHERE status = 'completed' GROUP BY strftime('%Y-%m-%d', updated_at_ms / 1000.0, 'unixepoch') ORDER BY timestamp").all();
      assert.deepEqual(usage.items.map((item) => item.timestamp), rows.map((row) => row.timestamp));
      assert.equal(usage.items[0].timestamp, Date.parse(timestamp));
      assert.ok(usage.items.at(-1).timestamp >= Date.parse(fork.session.createdAt));
    } finally { db.close(); }
    await host.client.appendCompaction('contract', { id: 'contract-compaction', summary: 'summary',
      throughMessageId: 'u1', tokensBefore: 9, createdAt: timestamp });
    const deleted = await host.bridge.call('session.deleteMessage', { sessionId: 'contract', messageId: 'a1' });
    const truncated = await host.bridge.call('session.truncateFrom', { sessionId: 'contract', fromMessageId: 'u2' });
    const session = await host.client.getSession('contract');
    const compaction = JSON.parse(session.compactionsJson[0]);
    return { forkMessages: fork.session.messages.map(({ role, content }) => ({ role, content })), revisions: revisions.revisions.map(({ revision_index, is_active, message_count }) => ({ revision_index, is_active, message_count })),
      context: { messages: context.messages, hasMoreBefore: context.hasMoreBefore, hasMoreAfter: context.hasMoreAfter, previousMatchId: context.previousMatchId, nextMatchId: context.nextMatchId },
      usage, deleted, truncated, messages: session.messagesJson.map(JSON.parse),
      compaction: { id: compaction.id, summary: compaction.summary, throughMessageId: compaction.throughMessageId, tokensBefore: compaction.tokensBefore } };
  } finally { await host.stop(); }
}

test('history contracts match Python Host for legacy-compatible operations', async () => {
  const node = await historyContract('node');
  const python = await historyContract('python');
  const normalizeGeneratedTimes = (result) => ({
    ...result,
    usage: {
      ...result.usage,
      items: result.usage.items.map((item) => ({ ...item, timestamp: 0 })),
    },
  });
  assert.deepEqual(normalizeGeneratedTimes(node), normalizeGeneratedTimes(python));
});

async function isoWeekContract(engine) {
  const dir = tempDir();
  const host = await startHost(dir, engine);
  const samples = [
    ['2015-12-31T23:59:59.999Z', '2015-W53'],
    ['2016-01-01T00:00:00.000Z', '2015-W53'],
    ['2016-01-04T00:00:00.000Z', '2016-W01'],
    ['2018-12-31T00:00:00.000Z', '2019-W01'],
    ['2019-01-01T00:00:00.000Z', '2019-W01'],
    ['2021-01-01T00:00:00.000Z', '2020-W53'],
    ['2021-01-04T00:00:00.000Z', '2021-W01'],
  ];
  try {
    for (const [timestamp, date] of samples) {
      const index = samples.findIndex((sample) => sample[0] === timestamp);
      const sessionId = 'week-' + index;
      await host.bridge.call('session.import', { session: { id: sessionId, createdAt: timestamp, updatedAt: timestamp },
        messages: [{ id: 'user-' + index, role: 'user', content: 'week fixture' }] });
      const usage = { operations: [{ inputTokens: index + 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0, reasoningTokens: 4 }] };
      const db = new DatabaseSync(host.dbPath);
      try { db.prepare('UPDATE turns SET updated_at_ms = ?, usage_json = ? WHERE session_id = ?').run(Date.parse(timestamp), JSON.stringify(usage), sessionId); }
      finally { db.close(); }
      assert.ok(date);
    }
    return await host.bridge.call('stats.getTokenUsageHistory', { bucket: 'week' });
  } finally { await host.stop(); }
}

test('usage history follows ISO week boundaries across year changes in Node and Python Hosts', async () => {
  const expected = [
    { date: '2015-W53', timestamp: Date.parse('2015-12-31T23:59:59.999Z'), inputTokens: 3, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 0, reasoningTokens: 8, turnCount: 2 },
    { date: '2016-W01', timestamp: Date.parse('2016-01-04T00:00:00.000Z'), inputTokens: 3, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0, reasoningTokens: 4, turnCount: 1 },
    { date: '2019-W01', timestamp: Date.parse('2018-12-31T00:00:00.000Z'), inputTokens: 9, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 0, reasoningTokens: 8, turnCount: 2 },
    { date: '2020-W53', timestamp: Date.parse('2021-01-01T00:00:00.000Z'), inputTokens: 6, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0, reasoningTokens: 4, turnCount: 1 },
    { date: '2021-W01', timestamp: Date.parse('2021-01-04T00:00:00.000Z'), inputTokens: 7, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0, reasoningTokens: 4, turnCount: 1 },
  ];
  const node = await isoWeekContract('node');
  const python = await isoWeekContract('python');
  assert.deepEqual(node.items, expected);
  assert.deepEqual(python.items, expected);
  assert.deepEqual(node, python);
  assert.deepEqual(node.totals, { inputTokens: 28, outputTokens: 14, cacheReadTokens: 21, cacheWriteTokens: 0, reasoningTokens: 28, turnCount: 7 });
});

test('replacement and revision activation preserve multi-turn order and invalidate edited compaction prefixes', async () => {
  const dir = tempDir();
  let host = await startHost(dir);
  const replacement = [...messages.slice(0, 3), { id: 'alt2', role: 'assistant', content: 'replacement answer' }];
  try {
    await host.bridge.call('session.import', { session: { id: 'ordered' }, messages: messages.slice(0, 2) });
    const { turnId } = await host.bridge.call('session.beginTurn', { sessionId: 'ordered' });
    for (const message of messages.slice(2)) await host.bridge.call('session.appendMessage', { sessionId: 'ordered', turnId, message });
    await host.bridge.call('session.endTurn', { turnId, status: 'completed' });
    await host.bridge.call('session.replaceMessages', { sessionId: 'ordered', messages: replacement });
    assert.deepEqual((await host.client.getSession('ordered')).messagesJson.map(JSON.parse), replacement);
    await host.bridge.call('session.saveRevision', { sessionId: 'ordered', rootUserId: 'u1', messages: [...replacement.slice(0, 3), { id: 'rev2', role: 'assistant', content: 'revision answer' }] });
    await host.bridge.call('session.activateRevision', { sessionId: 'ordered', rootUserId: 'u1', revisionIndex: 1 });
    assert.deepEqual((await host.client.getSession('ordered')).messagesJson.map(JSON.parse).map((m) => m.id), ['u1', 'a1', 'u2', 'rev2']);
    await host.client.appendCompaction('ordered', { id: 'ordered-compaction', summary: 'stale old question', throughMessageId: 'a1', tokensBefore: 10 });
    const edited = [{ ...messages[0], content: 'edited question' }, messages[1], messages[2], { id: 'rev2', role: 'assistant', content: 'revision answer' }];
    await host.bridge.call('session.replaceMessages', { sessionId: 'ordered', messages: edited });
    assert.deepEqual((await host.client.getSession('ordered')).compactionsJson, []);
    await host.stop();
    host = await startHost(dir);
    assert.deepEqual((await host.client.getSession('ordered')).messagesJson.map(JSON.parse), edited);
    assert.deepEqual((await host.client.getSession('ordered')).compactionsJson, []);
  } finally { await host.stop(); }
});

test('equal-time transcript turns keep rowid chronology and message sequence in both hosts', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    const host = await startHost(dir, engine);
    try {
      await host.bridge.call('session.import', { session: { id: 'equal-time' }, messages: [] });
      const turnIds = [];
      for (const [index, pair] of [messages.slice(0, 2), messages.slice(2, 4), messages.slice(4)].entries()) {
        const { turnId } = await host.bridge.call('session.beginTurn', { sessionId: 'equal-time' });
        turnIds.push(turnId);
        for (const message of pair) {
          await host.bridge.call('session.appendMessage', { sessionId: 'equal-time', turnId, message });
        }
        await host.bridge.call('session.endTurn', { turnId, status: 'completed' });
      }
      const db = new DatabaseSync(host.dbPath);
      try {
        db.prepare('UPDATE turns SET created_at_ms = 1000 WHERE session_id = ?').run('equal-time');
        for (const [turnId, offset] of [[turnIds[0], 20], [turnIds[1], 0], [turnIds[2], 10]]) {
          db.prepare('UPDATE turn_messages SET sequence = sequence + ? WHERE turn_id = ?').run(offset, turnId);
        }
      } finally { db.close(); }
      assert.deepEqual((await host.client.getSession('equal-time')).messagesJson.map(JSON.parse), messages, engine);
    } finally { await host.stop(); }
  }
});

test('activation refreshes the live revision before switching in both hosts', async () => {
  for (const engine of ['node', 'python']) {
    const host = await startHost(tempDir(), engine);
    const revisionOne = [
      { id: 'u1', role: 'user', content: 'question', revisionRootId: 'u1', revisionCount: 2, activeRevision: 1 },
      { id: 'a1', role: 'assistant', content: 'first answer' },
    ];
    const revisionTwo = [
      { ...revisionOne[0], activeRevision: 2 },
      { id: 'a2', role: 'assistant', content: 'second answer' },
    ];
    const live = [...revisionTwo,
      { id: 'u2', role: 'user', content: 'later prompt' },
      { id: 'a3', role: 'assistant', content: 'later answer' }];
    try {
      await host.bridge.call('session.import', { session: { id: 'revision-refresh' }, messages: live });
      await host.bridge.call('session.saveRevision', { sessionId: 'revision-refresh', rootUserId: 'u1', messages: revisionOne });
      await host.bridge.call('session.saveRevision', { sessionId: 'revision-refresh', rootUserId: 'u1', messages: revisionTwo, makeActive: true });
      await host.bridge.call('session.activateRevision', { sessionId: 'revision-refresh', rootUserId: 'u1', revisionIndex: 1 });
      const rows = (await host.bridge.call('session.listRevisions', { sessionId: 'revision-refresh', rootUserId: 'u1' })).revisions;
      assert.deepEqual(rows.map(({ revision_index, message_count }) => [revision_index, message_count]), [[1, 2], [2, 4]], engine);
      await host.bridge.call('session.activateRevision', { sessionId: 'revision-refresh', rootUserId: 'u1', revisionIndex: 2 });
      assert.deepEqual((await host.client.getSession('revision-refresh')).messagesJson.map(JSON.parse), live, engine);
    } finally { await host.stop(); }
  }
});

test('history rewrites preserve inserted message order and revision activation keeps the canonical prefix', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    const host = await startHost(dir, engine);
    const sessionId = (await host.client.createSession(dir, 'History order')).id;
    const original = [
      { id: 'u1', role: 'user', content: 'first' },
      { id: 'a1', role: 'assistant', content: 'answer one' },
      { id: 'u2', role: 'user', content: 'second' },
      { id: 'a2', role: 'assistant', content: 'answer two' },
    ];
    try {
      for (const pair of [original.slice(0, 2), original.slice(2)]) {
        const { turnId } = await host.bridge.call('session.beginTurn', { sessionId });
        for (const message of pair) await host.bridge.call('session.appendMessage', { sessionId, turnId, message });
        await host.bridge.call('session.endTurn', { turnId, status: 'completed' });
      }
      await host.bridge.call('session.truncateFrom', { sessionId, fromMessageId: 'u2' });
      await host.bridge.call('session.activateRevision', { sessionId, rootUserId: 'u2', revisionIndex: 1 });
      assert.deepEqual((await host.client.getSession(sessionId)).messagesJson.map(JSON.parse), original, engine);

      await host.client.appendCompaction(sessionId, { id: 'prefix', summary: 'prefix', throughMessageId: 'a1', tokensBefore: 10 });
      await host.client.appendCompaction(sessionId, { id: 'stale', summary: 'stale', throughMessageId: 'a2', tokensBefore: 10 });
      const rewritten = [...original.slice(0, 3), { id: 'inserted', role: 'assistant', content: 'inserted' },
        ...original.slice(3), { id: 'tail', role: 'assistant', content: 'appended' }];
      await host.bridge.call('session.replaceMessages', { sessionId, messages: rewritten });
      const result = await host.client.getSession(sessionId);
      assert.deepEqual(result.messagesJson.map(JSON.parse), rewritten, engine);
      assert.deepEqual(result.compactionsJson.map(JSON.parse).map(({ id }) => id), ['prefix'], engine);

      const { id: reorderedId } = await host.client.createSession(dir, 'History reorder');
      for (const pair of [original.slice(0, 2), original.slice(2)]) {
        const { turnId } = await host.bridge.call('session.beginTurn', { sessionId: reorderedId });
        for (const message of pair) await host.bridge.call('session.appendMessage', { sessionId: reorderedId, turnId, message });
        await host.bridge.call('session.endTurn', { turnId, status: 'completed' });
      }
      await host.client.appendCompaction(reorderedId, { id: 'stable-prefix', summary: 'stable', throughMessageId: 'u1', tokensBefore: 10 });
      await host.client.appendCompaction(reorderedId, { id: 'changed-prefix', summary: 'changed', throughMessageId: 'u2', tokensBefore: 10 });
      const reordered = [original[0], original[2], original[1], original[3]];
      await host.bridge.call('session.replaceMessages', { sessionId: reorderedId, messages: reordered });
      const reorderedSession = await host.client.getSession(reorderedId);
      assert.deepEqual(reorderedSession.messagesJson.map(JSON.parse), reordered, engine);
      assert.deepEqual(reorderedSession.compactionsJson.map((raw) => JSON.parse(raw).id), ['stable-prefix'], engine);

      const reversed = [...original.slice(2), ...original.slice(0, 2)];
      await host.bridge.call('session.replaceMessages', { sessionId: reorderedId, messages: reversed });
      assert.deepEqual((await host.client.getSession(reorderedId)).messagesJson.map(JSON.parse), reversed, engine);
    } finally { await host.stop(); }
  }
});

test('compactions survive only unchanged canonical prefixes across all history mutation paths', async () => {
  const host = await startHost(tempDir());
  const cases = [
    ['unchanged', 'session.replaceMessages', { messages: messages.map(({ id, role, content }) => ({ content, role, id })) }, ['early', 'late']],
    ['tail-edit', 'session.replaceMessages', { messages: [...messages.slice(0, 3), { ...messages[3], content: 'edited tail' }] }, ['early']],
    ['prefix-edit', 'session.replaceMessages', { messages: [{ ...messages[0], content: 'edited prefix' }, ...messages.slice(1)] }, []],
    ['reorder', 'session.replaceMessages', { messages: [messages[1], messages[0], ...messages.slice(2)] }, []],
    ['revision', 'session.activateRevision', { rootUserId: 'u1', revisionIndex: 1 }, []],
    ['truncate', 'session.truncateFrom', { fromMessageId: 'u2' }, ['early']],
    ['delete-prefix', 'session.deleteMessage', { messageId: 'u1' }, []],
    ['retract-prefix', 'session.retractPendingPrompt', { userMessageId: 'u1' }, []],
    ['delete-tail', 'session.deleteMessage', { messageId: 'a2' }, ['early']],
  ];
  try {
    for (const [sessionId, method, params, surviving] of cases) {
      await host.bridge.call('session.import', { session: { id: sessionId }, messages });
      for (const [id, throughMessageId] of [['early', 'a1'], ['late', 'a2']]) {
        await host.client.appendCompaction(sessionId, { id: sessionId + '-' + id, summary: id, throughMessageId, tokensBefore: 10 });
      }
      if (method === 'session.activateRevision') {
        await host.bridge.call('session.saveRevision', { sessionId, rootUserId: 'u1',
          messages: [{ ...messages[0], content: 'revision prefix' }, ...messages.slice(1)] });
      }
      await host.bridge.call(method, { sessionId, ...params });
      const session = await host.client.getSession(sessionId);
      assert.deepEqual(session.compactionsJson.map((raw) => JSON.parse(raw).summary), surviving, sessionId);
    }
  } finally { await host.stop(); }
});

test('history and compaction invalidation roll back together on a persistence failure', async () => {
  const dir = tempDir();
  const host = await startHost(dir);
  try {
    await host.bridge.call('session.import', { session: { id: 'rollback' }, messages });
    await host.client.appendCompaction('rollback', { id: 'rollback-compaction', summary: 'original prefix', throughMessageId: 'a1', tokensBefore: 10 });
    const before = await host.client.getSession('rollback');
    const db = new DatabaseSync(host.dbPath);
    try {
      db.exec("CREATE TRIGGER reject_compaction_invalidation BEFORE DELETE ON session_compactions BEGIN SELECT RAISE(ABORT, 'fixture persistence failure'); END");
    } finally { db.close(); }
    await assert.rejects(host.bridge.call('session.replaceMessages', { sessionId: 'rollback',
      messages: [{ ...messages[0], content: 'changed prefix' }, ...messages.slice(1)] }));
    const after = await host.client.getSession('rollback');
    assert.deepEqual(after.messagesJson, before.messagesJson);
    assert.deepEqual(after.compactionsJson, before.compactionsJson);
    assert.equal(after.updatedAt, before.updatedAt);
  } finally { await host.stop(); }
});

async function startProviderFixture() {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      const payload = { id: 'ctx', object: 'chat.completion.chunk', created: 1700000000, model: 'fixture',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture answer' }, finish_reason: null }] };
      res.write('data: ' + JSON.stringify(payload) + '\n\n');
      res.write('data: ' + JSON.stringify({ id: 'ctx', object: 'chat.completion.chunk', created: 1700000000,
        model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  return { requests, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    close: () => new Promise((resolveClose) => server.close(resolveClose)) };
}

function waitForSidecarTerminal(sidecar) {
  return new Promise((resolve, reject) => {
    const finish = (callback, value) => { clearTimeout(timer); unsubscribe(); callback(value); };
    const timer = setTimeout(() => finish(reject, new Error('native sidecar terminal event timeout')), 15000);
    const unsubscribe = sidecar.onNotification((method, params) => {
      if (method === 'native.agent.event' && ['agent_end', 'error'].includes(params?.event?.type)) finish(resolve, params);
    });
  });
}

test('Main Agent continuation uses persisted compaction without duplicating visible transcript', async () => {
  const dir = tempDir();
  const project = join(dir, 'project');
  const fs = await import('node:fs');
  fs.mkdirSync(project);
  const canonicalProject = realpathSync(project);
  let host = await startHost(dir);
  const provider = await startProviderFixture();
  let agent;
  try {
    await host.bridge.call('session.import', { session: { id: 'continue', projectPath: canonicalProject }, messages });
    await host.client.appendCompaction('continue', { id: 'resume', summary: 'remember the old question',
      throughMessageId: 'a1', tokensBefore: 12 });
    await host.stop();
    host = await startHost(dir);
    agent = new PythonHostAgent({ client: host.client });
    const run = await agent.runTurn({
      sessionId: 'continue', projectPath: canonicalProject, content: 'new prompt', userMessageId: 'new-user',
      provider: { id: 'fixture-provider', name: 'Fixture', vendorKey: 'custom', baseUrl: provider.baseUrl,
        apiStyle: 'openai-completions', authKind: 'none', enabled: true, modelId: 'fixture',
        models: [{ id: 'fixture', name: 'Fixture', enabled: true, contextWindow: 128000, maxTokens: 1024 }] },
    });
    assert.equal(run.result.status, 'completed', JSON.stringify(run.result));
    const request = provider.requests[0];
    assert.ok(request.messages.some((item) => JSON.stringify(item).includes('remember the old question')));
    assert.equal(request.messages.filter((item) => JSON.stringify(item).includes('new prompt')).length, 1);
    const persisted = await host.client.getSession('continue');
    const visible = persisted.messagesJson.map(JSON.parse);
    assert.deepEqual(visible.filter((item) => item.role === 'user').map((item) => item.id), ['u1', 'u2', 'new-user']);
    assert.equal(new Set(visible.map((item) => item.id)).size, visible.length);
    const usage = await host.bridge.call('stats.getTokenUsageHistory', { bucket: 'day' });
    assert.equal(usage.totals.turnCount, 2);
    assert.equal(usage.totals.inputTokens, 10);
    assert.equal(usage.totals.outputTokens, 2);
    const context = await host.bridge.call('search.context', { sessionId: 'continue', messageId: 'u1', query: 'old' });
    assert.equal(context.nextMatchId, 'a1');
    await agent.dispose();
    agent = undefined;
    await host.stop();
    host = await startHost(dir);
    assert.deepEqual((await host.client.getSession('continue')).messagesJson, persisted.messagesJson);
    assert.deepEqual(await host.bridge.call('stats.getTokenUsageHistory', { bucket: 'day' }), usage);
  } finally {
    await agent?.dispose();
    await host.stop();
    await provider.close();
  }
});

test('native Pi continuation keeps canonical history and compaction context across sidecar and Host restarts', async () => {
  const dir = tempDir();
  const home = join(dir, 'home');
  const agentDir = join(home, '.pi', 'agent');
  const project = join(dir, 'project');
  const sessionRoot = join(agentDir, 'sessions', '--fixture--');
  mkdirSync(sessionRoot, { recursive: true });
  mkdirSync(project);
  const projectPath = realpathSync(project);
  const provider = await startProviderFixture();
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: provider.baseUrl,
    api: 'openai-completions', models: [{ id: 'fixture-model', name: 'Fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16000, maxTokens: 1024 }] } } }));
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ fixture: { type: 'api_key', key: 'synthetic-test-key' } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ compaction: { enabled: false } }));
  const sessionPath = join(sessionRoot, 'native.jsonl');
  const initialEntries = [
    { type: 'session', version: 3, id: 'native-history-fixture', timestamp: '2025-01-01T00:00:00.000Z', cwd: projectPath },
    { type: 'model_change', id: 'model-1', parentId: null, timestamp: '2025-01-01T00:00:01.000Z', provider: 'fixture', modelId: 'fixture-model' },
    { type: 'message', id: 'old-user', parentId: 'model-1', timestamp: '2025-01-01T00:00:02.000Z', message: { role: 'user', content: [{ type: 'text', text: 'compacted old question' }], timestamp: 1 } },
    { type: 'message', id: 'old-assistant', parentId: 'old-user', timestamp: '2025-01-01T00:00:03.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'compacted old answer' }], provider: 'fixture', model: 'fixture-model', stopReason: 'stop', timestamp: 2, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
    { type: 'compaction', id: 'compact-1', parentId: 'old-assistant', timestamp: '2025-01-01T00:00:04.000Z', summary: 'native durable compaction summary', firstKeptEntryId: 'tail-user', tokensBefore: 20 },
    { type: 'message', id: 'tail-user', parentId: 'compact-1', timestamp: '2025-01-01T00:00:05.000Z', message: { role: 'user', content: [{ type: 'text', text: 'retained native tail' }], timestamp: 3 } },
  ];
  const initialText = initialEntries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
  writeFileSync(sessionPath, initialText);
  let host = await startHost(dir);
  let sidecar;
  const requests = [];
  try {
    for (let continuation = 0; continuation < 2; continuation += 1) {
      sidecar = new AgentSidecar({ launch: { command: process.execPath,
        args: [join(ROOT, 'packages/agent-runtime/dist/sidecar.js')], env: { ...process.env, HOME: home, USERPROFILE: home }, cwd: projectPath },
        onStderr: (text) => requests.push({ stderr: text }) });
      sidecar.setHost(host.bridge);
      const listed = await sidecar.call('native.session.list', { projectPaths: [projectPath] });
      assert.equal(listed.sessions.length, 1);
      const sessionId = listed.sessions[0].id;
      assert.equal(listed.sessions[0].capabilities.canPrompt, true);
      const detail = await sidecar.call('native.session.get', { id: sessionId });
      const visibleBefore = detail.session.messages.map((message) => message.content);
      assert.deepEqual(visibleBefore.slice(0, 4), [
        'compacted old question', 'compacted old answer', 'native durable compaction summary', 'retained native tail',
      ]);
      if (continuation > 0) assert.deepEqual(visibleBefore.slice(4), ['native continuation 0', 'fixture answer']);
      const prompt = 'native continuation ' + continuation;
      const terminal = waitForSidecarTerminal(sidecar);
      await sidecar.call('agent.prompt', { sessionId, content: prompt });
      const event = await terminal;
      assert.equal(event.event.type, 'agent_end', JSON.stringify(event));
      const contents = readFileSync(sessionPath, 'utf8');
      assert.equal(contents.slice(0, initialText.length), initialText);
      const persisted = contents.trimEnd().split('\n').map(JSON.parse);
      assert.deepEqual(persisted.slice(0, initialEntries.length), initialEntries);
      assert.equal(new Set(persisted.map((entry) => entry.id)).size, persisted.length);
      const after = await sidecar.call('native.session.get', { id: sessionId });
      assert.equal(after.session.messages.filter((message) => message.role === 'user' && message.content === prompt).length, 1);
      if (continuation > 0) assert.equal(after.session.messages.filter((message) => message.role === 'user' && message.content === 'native continuation 0').length, 1);
      requests.push(...provider.requests.splice(0));
      const request = requests.filter((item) => Array.isArray(item.messages)).at(-1);
      assert.ok(request, 'native sidecar sent a model request');
      assert.ok(JSON.stringify(request.messages).includes('native durable compaction summary'));
      assert.ok(JSON.stringify(request.messages).includes('retained native tail'));
      assert.equal(JSON.stringify(request.messages).includes('compacted old question'), false);
      if (continuation > 0) assert.ok(JSON.stringify(request.messages).includes('native continuation 0'));
      const db = new DatabaseSync(host.dbPath, { readOnly: true });
      try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 0); }
      finally { db.close(); }
      await sidecar.dispose();
      sidecar = undefined;
      await host.stop();
      if (continuation === 0) host = await startHost(dir);
    }
  } finally {
    await sidecar?.dispose();
    await host.stop();
    await provider.close();
  }
});

test('structured content search uses Python-compatible repr across Hosts', async () => {
  for (const engine of ['node', 'python']) {
    const dir = tempDir();
    const host = await startHost(dir, engine);
    try {
      await host.bridge.call('session.import', {
        session: { id: 'structured-search' },
        messages: [
          { id: 'anchor', role: 'user', content: 'anchor' },
          { id: 'structured', role: 'assistant', content: [{ type: 'text', text: 'needle' }] },
        ],
      });
      const context = await host.bridge.call('search.context', {
        sessionId: 'structured-search', messageId: 'anchor', query: "'type':",
      });
      assert.equal(context.nextMatchId, 'structured', engine);
    } finally {
      await host.stop();
    }
  }
});
