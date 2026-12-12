import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseUrl, readLiveLock, remoteLock } from '../shared/paths.ts';

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const saved = { COPLAN_REMOTE: process.env['COPLAN_REMOTE'], COPLAN_TOKEN: process.env['COPLAN_TOKEN'] };
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

test('COPLAN_REMOTE and COPLAN_TOKEN name a remote daemon, and only both do', () => {
  withEnv({ COPLAN_REMOTE: 'https://plan.lan:8443/', COPLAN_TOKEN: 't' }, () => {
    const lock = remoteLock();
    assert.equal(baseUrl(lock!), 'https://plan.lan:8443');
    assert.equal(lock!.token, 't');
    assert.equal(readLiveLock()?.origin, 'https://plan.lan:8443');
  });
  withEnv({ COPLAN_REMOTE: 'http://plan.lan:4321', COPLAN_TOKEN: undefined }, () => assert.equal(remoteLock(), null));
  withEnv({ COPLAN_REMOTE: 'ftp://plan.lan', COPLAN_TOKEN: 't' }, () => assert.equal(remoteLock(), null));
  withEnv({ COPLAN_REMOTE: 'not a url', COPLAN_TOKEN: 't' }, () => assert.equal(remoteLock(), null));
});

test('sessions on two machines with the same folder and pid are told apart', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'cc-harness-remote-'));
  process.env['CC_HARNESS_HOME'] = home;
  try {
    const { SessionStore } = await import('../daemon/store.ts');
    const store = new SessionStore();
    store.ensure('a', '/code/app');
    store.update('a', { machine: 'desktop', claudePid: 7 });
    store.ensure('b', '/code/app');
    store.update('b', { machine: 'laptop', claudePid: 7 });
    assert.equal(store.findByCwd('/code/app', undefined, 'laptop')?.sessionId, 'b');
    assert.equal(store.findByPid(7, undefined, 'desktop')?.sessionId, 'a');
    assert.equal(store.findByCwd('/code/app'), undefined, 'a local call never lands on a remote session');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a self-hosted daemon takes each listed key, refuses others, and trusts each public address', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const home = mkdtempSync(join(tmpdir(), 'cc-harness-keys-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const daemon = spawn(process.execPath, [resolve(import.meta.dirname, '..', 'daemon', 'main.js')], {
    env: { ...process.env, CC_HARNESS_HOME: home, COPLAN_PORT: String(port), COPLAN_TOKEN: 'k1, k2', COPLAN_SELF_HOSTED: '1', COPLAN_PUBLIC_URL: 'http://127.0.0.1:5000,http://127.0.0.1:6000' },
    stdio: 'ignore',
  });
  try {
    const call = (key: string, origin?: string) =>
      fetch(`http://127.0.0.1:${port}/api/sessions`, { method: 'GET', headers: { authorization: `Bearer ${key}`, ...(origin ? { origin } : {}) } }).then((r) => r.status);
    for (let i = 0; i < 50 && (await call('k1').catch(() => 0)) !== 200; i++) await sleep(100);
    assert.equal(await call('k1'), 200);
    assert.equal(await call('k2'), 200);
    assert.equal(await call('k3'), 401);
    const post = (origin: string) =>
      fetch(`http://127.0.0.1:${port}/api/login/ticket`, { method: 'POST', headers: { authorization: 'Bearer k1', origin, 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status);
    assert.equal(await post('http://127.0.0.1:6000'), 200);
    assert.equal(await post('http://127.0.0.1:7000'), 403);
  } finally {
    daemon.kill();
    // Gone before its folder is: it writes there as it exits.
    await new Promise((done) => (daemon.exitCode === null ? daemon.once('exit', done) : done(null)));
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

/** A self-hosted daemon on a free port, for one test: `call` reaches it, `stop` ends it and removes its folder. */
async function selfHosted(env: Record<string, string>) {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const home = mkdtempSync(join(tmpdir(), 'cc-harness-self-'));
  const port = Number(env['COPLAN_PORT']) || 20000 + Math.floor(Math.random() * 20000);
  const daemon = spawn(process.execPath, [resolve(import.meta.dirname, '..', 'daemon', 'main.js')], {
    env: { ...process.env, CC_HARNESS_HOME: home, COPLAN_SELF_HOSTED: '1', ...env, COPLAN_PORT: String(port) },
    stdio: 'ignore',
  });
  const call = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${route}`, init);
  for (let i = 0; i < 50 && !(await call('/health').then((r) => r.ok).catch(() => false)); i++) await sleep(100);
  return {
    call,
    port,
    log: () => {
      try {
        return readFileSync(join(home, 'daemon.log'), 'utf8');
      } catch {
        return '';
      }
    },
    stop: async () => {
      daemon.kill();
      await new Promise((done) => (daemon.exitCode === null ? daemon.once('exit', done) : done(null)));
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

test('a browser signs in with a key it types, and each miss makes it wait longer', async () => {
  const { setTimeout: sleep } = await import('node:timers/promises');
  const server = await selfHosted({ COPLAN_TOKEN: 'k1,k2' });
  try {
    const login = (key: unknown) =>
      server.call('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) }).then(async (r) => ({ status: r.status, body: (await r.json()) as { token?: string; retryAfter?: number } }));
    assert.deepEqual(await login('k2'), { status: 200, body: { token: 'k2' } }, 'any listed key, handed back to keep');
    assert.equal((await login('wrong-key-1')).body.retryAfter, 1);
    assert.equal((await login('k1')).status, 429, 'even the right key waits out the backoff');
    await sleep(1100);
    assert.deepEqual(await login('wrong-key-2'), { status: 401, body: { error: "That key or code didn't match.", retryAfter: 2 } }, 'the wait doubles');
    await sleep(2100);
    assert.equal((await login(42)).status, 401, 'not a string is a miss');
    await sleep(4100);
    assert.deepEqual(await login(' k1 '), { status: 200, body: { token: 'k1' } });
    assert.equal((await login('wrong-key-3')).body.retryAfter, 1, 'a hit starts the count again');
    assert.ok(!/wrong-key/.test(server.log()), 'a key typed is never logged');
    // The ticket sign-in a `coplan open` link uses is unchanged.
    assert.equal((await server.call('/api/login?ticket=nope', { method: 'POST' })).status, 401);
  } finally {
    await server.stop();
  }
});

test('a one-time code from `coplan url --code` signs a phone in once, in place of the key', async () => {
  const server = await selfHosted({ COPLAN_TOKEN: 'k1,k2' });
  try {
    const issue = (headers: Record<string, string>) => server.call('/api/login/code', { method: 'POST', headers });
    assert.equal((await issue({})).status, 401, 'only a key holder can make one');
    const { code, expiresInMinutes } = (await (await issue({ authorization: 'Bearer k2' })).json()) as { code: string; expiresInMinutes: number };
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/, 'short, in letters that cannot be misread');
    assert.equal(expiresInMinutes, 5);
    const login = (key: string) =>
      server.call('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) }).then(async (r) => ({ status: r.status, body: (await r.json()) as { token?: string } }));
    assert.deepEqual(await login(` ${code.toLowerCase().replace('-', ' ')} `), { status: 200, body: { token: 'k1' } }, 'typed loosely, it trades for the main key');
    assert.equal((await login(code)).status, 401, 'good once');
  } finally {
    await server.stop();
  }
});

test('`coplan doctor --server` checks a deployment from outside, and says what to fix', async () => {
  const { spawnSync } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const doctor = (...args: string[]) => {
    const r = spawnSync(process.execPath, [resolve(import.meta.dirname, '..', 'cli', 'main.js'), 'doctor', ...args], { encoding: 'utf8', env: { ...process.env, COPLAN_TOKEN: '', COPLAN_REMOTE: '' } });
    return { code: r.status, out: r.stdout };
  };
  const port = 20000 + Math.floor(Math.random() * 20000);
  // Reached as 0.0.0.0, a name it was never told is its own. Not 127.0.0.2: macOS routes only 127.0.0.1 to loopback.
  const server = await selfHosted({ COPLAN_TOKEN: 'k1', COPLAN_BIND: '0.0.0.0', COPLAN_PORT: String(port) });
  try {
    const own = `http://127.0.0.1:${port}`;
    let r = doctor('--server', own, '--key', 'k1');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /✓ HTTP on this machine/);
    assert.match(r.out, /✓ Reachable — Coplan/);
    assert.match(r.out, /✓ Key — accepted; 0 sessions/);
    assert.doesNotMatch(r.out, /Proxy sign-in/, 'not checked when proxy mode is off');

    r = doctor('--server', own, '--key', 'nope');
    assert.equal(r.code, 1);
    assert.match(r.out, /✗ Key — refused: use one of the keys in the server's COPLAN_TOKEN/);

    r = doctor('--server', `http://0.0.0.0:${port}`, '--key', 'k1');
    assert.equal(r.code, 1);
    assert.match(r.out, /✗ Reachable — Coplan refused the host name 0\.0\.0\.0: set COPLAN_PUBLIC_URL=http:\/\/0\.0\.0\.0:\d+/);

    r = doctor('--server', `http://127.0.0.1:${port + 1}`);
    assert.equal(r.code, 1);
    assert.match(r.out, /✗ Reachable — no answer \(ECONNREFUSED\)/);
  } finally {
    await server.stop();
  }
  // The host name is right, but its origin is not: the port is missing from COPLAN_PUBLIC_URL.
  const proxied = await selfHosted({ COPLAN_TOKEN: 'k1', COPLAN_BIND: '0.0.0.0', COPLAN_PUBLIC_URL: 'http://0.0.0.0', COPLAN_TRUSTED_PROXY_HEADER: 'Remote-User', COPLAN_PROXY_SECRET: 'proxy-secret-0123456789' });
  try {
    let r = doctor('--server', `http://0.0.0.0:${proxied.port}`, '--key', 'k1');
    assert.equal(r.code, 1);
    assert.match(r.out, /✗ Browser writes — refused from http:\/\/0\.0\.0\.0:\d+: set COPLAN_PUBLIC_URL to exactly/);

    r = doctor('--server', `http://127.0.0.1:${proxied.port}`, '--key', 'k1');
    assert.equal(r.code, 0, 'keys still work, so it warns rather than fails');
    assert.match(r.out, /! Proxy sign-in — on in Coplan, but this request reached it without the edge's identity \(401\)/);
  } finally {
    await proxied.stop();
  }
});

test('behind a trusted proxy, the page needs no key, but only with the proxy secret, and agents still do', async () => {
  const SECRET = 'proxy-secret-0123456789';
  const server = await selfHosted({ COPLAN_TOKEN: 'k1', COPLAN_TRUSTED_PROXY_HEADER: 'Remote-User', COPLAN_PROXY_SECRET: SECRET });
  try {
    const sessions = (headers: Record<string, string>) => server.call('/api/sessions', { headers });
    const ok = await sessions({ 'remote-user': 'ada@example.com', 'x-coplan-proxy-secret': SECRET });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { user: string }).user, 'ada@example.com', 'the page is told who signed in');
    assert.equal((await sessions({ 'remote-user': 'ada@example.com' })).status, 401, 'the header alone is anyone');
    assert.equal((await sessions({ 'remote-user': 'ada@example.com', 'x-coplan-proxy-secret': 'wrong' })).status, 401);
    assert.equal((await sessions({ 'x-coplan-proxy-secret': SECRET })).status, 401, 'the secret alone names no one');
    const asProxy = { 'remote-user': 'ada@example.com', 'x-coplan-proxy-secret': SECRET, 'content-type': 'application/json' };
    assert.equal((await server.call('/mcp/plan_read', { method: 'POST', headers: asProxy, body: '{}' })).status, 401, 'MCP still needs a key');
    assert.equal((await server.call('/hook/SessionStart', { method: 'POST', headers: asProxy, body: '{}' })).status, 401, 'and so do hooks');
    assert.equal((await sessions({ authorization: 'Bearer k1' })).status, 200, 'and a key still works');
  } finally {
    await server.stop();
  }
});

test('a daemon told to trust a proxy header without a secret refuses to start', async () => {
  const { spawnSync } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const run = spawnSync(process.execPath, [resolve(import.meta.dirname, '..', 'daemon', 'main.js')], {
    env: { ...process.env, CC_HARNESS_HOME: '/nonexistent-coplan-home', COPLAN_TOKEN: 'k1', COPLAN_TRUSTED_PROXY_HEADER: 'Remote-User', COPLAN_PROXY_SECRET: '' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /COPLAN_PROXY_SECRET/);
});
