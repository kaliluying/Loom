import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentSidecar } from '@loom/host-runtime';

for (const close of ['host disposal', 'SIGTERM', 'SIGINT', 'stdout disconnect', 'stdout EPIPE']) {
  test(`native Pi saves a rotated OAuth fixture during ${close}`, {
    skip: ['SIGTERM', 'SIGINT'].includes(close) && process.platform === 'win32', timeout: 25_000,
  }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'loom-native-oauth-'));
    const agentDir = join(home, '.pi', 'agent');
    const sessionDir = join(agentDir, 'sessions', 'fixture');
    const authPath = join(agentDir, 'auth.json');
    const auth = { type: 'oauth', access: 'fixture-old-access', refresh: 'fixture-old-refresh', expires: 0 };
    const refresh = Promise.withResolvers();
    const shutdown = Promise.withResolvers();
    let response;
    let sidecar;
    let unexpectedRequest;
    const server = createServer(async (req, res) => {
      if (req.url !== '/v1/oauth/token') {
        res.writeHead(503).end();
        return;
      }
      try {
        assert.equal(req.method, 'POST');
        assert.equal(req.url, '/v1/oauth/token');
        let body = '';
        for await (const chunk of req) body += chunk;
        assert.equal(new URLSearchParams(body).get('refresh_token'), auth.refresh);
        response = res;
        refresh.resolve();
      } catch (error) {
        unexpectedRequest = error;
        refresh.reject(error);
        res.writeHead(500).end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const gateway = `http://127.0.0.1:${server.address().port}`;
    try {
      await mkdir(sessionDir, { recursive: true });
      await writeFile(authPath, JSON.stringify({ 'fixture-radius': { ...auth, gateway } }), { mode: 0o600 });
      await writeFile(join(agentDir, 'models.json'), JSON.stringify({
        providers: { 'fixture-radius': { baseUrl: gateway, oauth: 'radius' } },
      }));
      await writeFile(join(agentDir, 'models-store.json'), JSON.stringify({
        'fixture-radius': {
          models: [{
            id: 'fixture-model', name: 'Fixture', api: 'pi-messages', provider: 'fixture-radius', baseUrl: gateway,
            reasoning: false, input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100,
          }],
          checkedAt: Date.now(), source: gateway,
        },
      }));
      const sessionEntries = [
        { type: 'session', version: 3, id: 'fixture', cwd: home, timestamp: '2026-01-01T00:00:00.000Z' },
        { type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', provider: 'fixture-radius', modelId: 'fixture-model' },
      ];
      await writeFile(join(sessionDir, 'fixture.jsonl'), sessionEntries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      const entry = new URL('../../../packages/agent-runtime/dist/sidecar.js', import.meta.url).href;
      const bootstrap = String.raw`
        const fetchLocal = globalThis.fetch;
        globalThis.fetch = (input, options) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.origin !== ${JSON.stringify(gateway)}) throw new Error('Fixture refuses external network requests');
          return fetchLocal(input, options);
        };
        process.on('SIGTERM', () => process.stderr.write('fixture-shutdown\n'));
        process.on('SIGINT', () => process.stderr.write('fixture-shutdown\n'));
        process.on('SIGUSR1', () => {
          process.stdout.emit('error', Object.assign(new Error('fixture EPIPE'), { code: 'EPIPE' }));
          process.stdout.emit('error', Object.assign(new Error('fixture EPIPE'), { code: 'EPIPE' }));
        });
        process.stderr.write('fixture-pid:' + process.pid + '\n');
        await import(${JSON.stringify(entry)});
      `;
      let pid;
      sidecar = new AgentSidecar({
        launch: {
          command: process.execPath, args: ['--input-type=module', '-e', bootstrap], cwd: home,
          env: { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' },
        },
        onStderr: (line) => {
          if (line.includes('fixture-shutdown')) shutdown.resolve();
          const match = /fixture-pid:(\d+)/.exec(line);
          if (match) pid = Number(match[1]);
        },
      });
      const exit = Promise.withResolvers();
      sidecar.onExit(exit.resolve);
      const { sessions } = await sidecar.call('native.session.list');
      assert.equal(sessions.length, 1);
      await sidecar.call('agent.prompt', { sessionId: sessions[0].id, content: 'fixture prompt' });
      await refresh.promise;
      const closing = close === 'host disposal' ? sidecar.dispose() : exit.promise;
      if (close === 'stdout disconnect') sidecar.child.stdout.destroy();
      if (close === 'stdout EPIPE') {
        assert.ok(pid);
        process.kill(pid, 'SIGUSR1');
      }
      if (['SIGTERM', 'SIGINT'].includes(close)) {
        assert.ok(pid);
        process.kill(pid, close === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
        await Promise.race([
          shutdown.promise,
          closing.then(() => assert.fail('Sidecar exited without entering shutdown')),
        ]);
      }
      // Exercise the old host deadline while holding the token response at the network boundary.
      if (close === 'host disposal') {
        await Promise.race([
          delay(2_200),
          closing.then(() => assert.fail('Sidecar exited before the refresh completed')),
        ]);
      }
      assert.equal(JSON.parse(await readFile(authPath, 'utf8'))['fixture-radius'].refresh, auth.refresh);
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        access_token: 'fixture-new-access', refresh_token: 'fixture-new-refresh', expires_in: 3600,
      }));
      await closing;
      const saved = JSON.parse(await readFile(authPath, 'utf8'))['fixture-radius'];
      assert.equal(saved.refresh, 'fixture-new-refresh');
      assert.equal(saved.access, 'fixture-new-access');
      assert.equal(saved.gateway, gateway);
      assert.ifError(unexpectedRequest);
      await assert.rejects(stat(authPath + '.lock'), { code: 'ENOENT' });
      await assert.rejects(stat(join(sessionDir, 'fixture.jsonl.loom.lock')), { code: 'ENOENT' });
    } finally {
      response?.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await sidecar?.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
}
