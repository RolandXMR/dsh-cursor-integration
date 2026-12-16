import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

async function verifyDesktopRemote(root) {
  const assert = require('node:assert/strict');
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const { pathToFileURL } = require('node:url');
  const installed = name => pathToFileURL(require.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })).href;
  const load = name => import(installed(name));
  const { Context } = await load('@deepseek-ai/cordis');
  const registry = await load('@deepseek-ai/dsh-typert-registry');
  const connection = await load('@deepseek-ai/dsh-client-connection');
  const desktopAuth = await load('@deepseek-ai/dsh-host-authentication-desktop');
  const remoteAccess = await load('@deepseek-ai/dsh-api-remote-access');
  const { TypertGatewayService } = await load('@deepseek-ai/dsh-api-gateway');
  const source = readFileSync(join(root, 'src/ui-remote.js'), 'utf8')
    .replace("'@deepseek-ai/dsh-typert-protocol'", JSON.stringify(installed('@deepseek-ai/dsh-typert-protocol')));
  const { installUiRemote } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

  const host = new Context();
  try {
    await host.plugin(registry.default);
    await host.plugin(connection);
    await host.plugin(remoteAccess.default);
    await host.plugin(TypertGatewayService);
    const secret = 'D'.repeat(43);
    await host.plugin(desktopAuth, { readSecret: () => secret });
    assert.equal(host.connection.authentication.authenticate({ headers: {} }).rejection, 401);
    const desktop = host.connection.authentication.authenticate({ headers: { cookie: `dsh-desktop-session=${secret}` } }).peer;
    assert.ok(desktop);
    assert.notEqual(desktop, host.connection.browserPeer);
    const calls = [];
    await host.plugin(Object.assign(ctx => {
      installUiRemote(ctx, { async call(action) {
        calls.push(action);
        return { configured: false, state: 'idle', models: [], modelCount: 0 };
      } });
    }, { inject: ['typert', 'connection'] }));

    const api = host.connection.createPeer({ principal: { kind: 'owner' } });
    const methods = ['status', 'start', 'cancel', 'refresh', 'signOut'];
    for (const method of methods) {
      const args = method === 'cancel' ? { attemptId: 'fixture' } : {};
      const request = { namespace: 'cursorIntegration', method, args };
      await assert.rejects(host.typertGateway.invoke({ ...request, peer: api }), { code: 'cursor/forbidden' });
      await assert.rejects(host.cursorIntegration[method](...Object.values(args)), { code: 'cursor/forbidden' });
      assert.equal((await host.typertGateway.invoke({ ...request, peer: desktop })).configured, false);
    }
    assert.deepEqual(calls, methods);
  } finally { await host.fiber.dispose(); }
}

test('Desktop authentication admits Cursor account controls and denies other owner Peers', { timeout: 30_000 }, t => {
  const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = process.env;
  if (!DSH_INSTALL_DIR || !DSH_NODE_EXECUTABLE) {
    t.skip('Installed DSH runtime is unavailable');
    return;
  }
  const root = resolve(import.meta.dirname, '..');
  const program = `(${verifyDesktopRemote.toString()})(${JSON.stringify(root)}).catch(error => { console.error(error); process.exitCode = 1; });`;
  const result = spawnSync(DSH_NODE_EXECUTABLE, ['-e', program], {
    cwd: root, encoding: 'utf8', timeout: 25_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
