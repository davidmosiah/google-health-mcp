// Regression tests for: HTTP auth + Host check, --print-url/--code PKCE
// round-trip, exchange_code intent gate, and stale token-lock recovery.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, utimesSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHttpGuardConfig, isAllowedHostHeader, isAuthorized } from '../dist/services/http-guard.js';
import { loadPendingAuth, pendingAuthPath, savePendingAuth, PENDING_AUTH_MAX_AGE_MS } from '../dist/services/pending-auth.js';
import { TokenStore } from '../dist/services/token-store.js';

const TOKEN = 'x'.repeat(40);

// ---------- http guard (unit) ----------
{
  const local = buildHttpGuardConfig({ GOOGLE_HEALTH_MCP_PORT: '3000' });
  assert.equal(local.host, '127.0.0.1');
  assert.equal(local.authToken, undefined, 'loopback without a token stays allowed');
  assert.ok(isAllowedHostHeader('127.0.0.1:3000', local));
  assert.ok(isAllowedHostHeader('localhost:3000', local));
  assert.ok(!isAllowedHostHeader('evil.example:3000', local), 'DNS-rebinding Host must be rejected');
  assert.ok(!isAllowedHostHeader(undefined, local));
  assert.ok(isAuthorized(undefined, local), 'no token configured means no auth check');

  assert.throws(() => buildHttpGuardConfig({ GOOGLE_HEALTH_MCP_HOST: '0.0.0.0' }), /without authentication/);
  assert.throws(() => buildHttpGuardConfig({ GOOGLE_HEALTH_MCP_HOST: '0.0.0.0', GOOGLE_HEALTH_MCP_AUTH_TOKEN: 'short' }), /at least 32/);

  const remote = buildHttpGuardConfig({ GOOGLE_HEALTH_MCP_HOST: '0.0.0.0', GOOGLE_HEALTH_MCP_PORT: '8080', GOOGLE_HEALTH_MCP_AUTH_TOKEN: TOKEN, GOOGLE_HEALTH_MCP_ALLOWED_HOSTS: 'health.example.com' });
  assert.ok(isAllowedHostHeader('health.example.com', remote));
  assert.ok(isAuthorized(`Bearer ${TOKEN}`, remote));
  assert.ok(!isAuthorized(`Bearer ${'y'.repeat(40)}`, remote));
  assert.ok(!isAuthorized(undefined, remote));
}

// ---------- http guard (live server) ----------
function request(port, { host, auth } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (host) headers.host = host;
    if (auth) headers.authorization = auth;
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  });
}

{
  const port = String(44000 + Math.floor(Math.random() * 1000));
  const child = spawn(process.execPath, ['dist/index.js', '--http'], {
    env: { ...process.env, GOOGLE_HEALTH_MCP_PORT: port, GOOGLE_HEALTH_MCP_HOST: '127.0.0.1', GOOGLE_HEALTH_MCP_AUTH_TOKEN: TOKEN },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  try {
    let status;
    for (let i = 0; i < 100 && status === undefined; i += 1) {
      try { status = await request(port, { host: `evil.example:${port}`, auth: `Bearer ${TOKEN}` }); }
      catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.equal(status, 421, 'foreign Host header is rejected');
    assert.equal(await request(port, { host: `127.0.0.1:${port}` }), 401, 'missing token is rejected');
    assert.equal(await request(port, { host: `127.0.0.1:${port}`, auth: `Bearer ${TOKEN}` }), 200, 'valid token reaches MCP');
  } finally {
    child.kill('SIGTERM');
  }

  const refused = spawnSync(process.execPath, ['dist/index.js', '--http'], {
    env: { ...process.env, GOOGLE_HEALTH_MCP_HOST: '0.0.0.0', GOOGLE_HEALTH_MCP_AUTH_TOKEN: '' },
    encoding: 'utf8', timeout: 10_000
  });
  assert.notEqual(refused.status, 0, 'non-loopback bind without a token must not start');
  assert.match(refused.stderr, /requires loopback|without authentication/);
}

// ---------- pending PKCE verifier for --print-url / --code ----------
{
  const dir = mkdtempSync(join(tmpdir(), 'gh-mcp-pending-'));
  const tokenPath = join(dir, 'tokens.json');
  const env = {
    ...process.env,
    HOME: dir,
    GOOGLE_HEALTH_CLIENT_ID: 'client-id',
    GOOGLE_HEALTH_CLIENT_SECRET: 'client-secret',
    GOOGLE_HEALTH_REDIRECT_URI: 'http://127.0.0.1:39999/callback',
    GOOGLE_HEALTH_TOKEN_PATH: tokenPath
  };
  const printed = spawnSync(process.execPath, ['dist/index.js', 'auth', '--print-url'], { env, encoding: 'utf8' });
  assert.equal(printed.status, 0, printed.stderr);
  const url = new URL(printed.stdout.trim());
  const pending = await loadPendingAuth(tokenPath);
  assert.ok(pending, '--print-url saves the PKCE verifier');
  assert.equal(pending.state, url.searchParams.get('state'));
  assert.equal(statSync(pendingAuthPath(tokenPath)).mode & 0o777, 0o600, 'verifier file is owner-only');

  const { createHash } = await import('node:crypto');
  const challenge = createHash('sha256').update(pending.codeVerifier).digest('base64url');
  assert.equal(challenge, url.searchParams.get('code_challenge'), 'saved verifier matches the printed challenge');

  // A redirect carrying the wrong state must be refused before any network call.
  const wrong = spawnSync(process.execPath, ['dist/index.js', 'auth', '--code', 'http://127.0.0.1:39999/callback?code=abc&state=nope'], { env, encoding: 'utf8' });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /state mismatch/);

  // Expired verifiers are ignored.
  writeFileSync(pendingAuthPath(tokenPath), JSON.stringify({ ...pending, createdAt: Date.now() - PENDING_AUTH_MAX_AGE_MS - 1 }));
  assert.equal(await loadPendingAuth(tokenPath), null);
  await savePendingAuth(tokenPath, { state: 's', codeVerifier: 'v' });
  assert.equal((await loadPendingAuth(tokenPath)).codeVerifier, 'v');
}

// ---------- stale token lock ----------
{
  const dir = mkdtempSync(join(tmpdir(), 'gh-mcp-lock-'));
  const tokenPath = join(dir, 'tokens.json');
  const store = new TokenStore(tokenPath);

  // Lock left by a process that no longer exists.
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  writeFileSync(`${tokenPath}.lock`, `${dead.stdout}\n${new Date().toISOString()}\n`);
  const started = Date.now();
  assert.equal(await store.withLock(async () => 'ran'), 'ran');
  assert.ok(Date.now() - started < 5000, 'dead-owner lock is recovered quickly, not after the 15s timeout');
  assert.ok(!existsSync(`${tokenPath}.lock`));

  // Very old lock, even with a live pid (pid reuse), is recovered.
  writeFileSync(`${tokenPath}.lock`, `${process.ppid}\n`);
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(`${tokenPath}.lock`, old, old);
  assert.equal(await store.withLock(async () => 'ran'), 'ran');

  // A fresh lock held by a live process is respected (we wait, then time out is not tested here).
  writeFileSync(`${tokenPath}.lock`, `${process.ppid}\n`);
  let ran = false;
  const pendingLock = store.withLock(async () => { ran = true; });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(ran, false, 'live fresh lock must not be stolen');
  const { unlinkSync } = await import('node:fs');
  unlinkSync(`${tokenPath}.lock`);
  await pendingLock;
  assert.equal(ran, true);
  void readFileSync;
}

console.log(JSON.stringify({ ok: true, test: 'review-hardening' }));
