// Token lock: abandoned locks are taken over, live holders keep theirs, and the
// lock really excludes concurrent refreshes across processes. No network, no real
// tokens: every case runs in its own temporary directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TokenStore } from "../dist/services/token-store.js";

// staleMs is well above QUICK_MS, so "taken over at once" can't be mistaken for
// "waited until the heartbeat went stale", even on a slow runner.
const FAST = { retryMs: 20, staleMs: 1_500, heartbeatMs: 100, timeoutMs: 4_000 };
const QUICK_MS = 1_000;
const OLD_MS = 60_000;
const root = await fs.mkdtemp(join(tmpdir(), "gh-token-lock-"));
const childScript = join(root, "child.mjs");
const distUrl = pathToFileURL(resolve("dist/services/token-store.js")).href;

await fs.writeFile(childScript, `
import { constants, promises as fs } from "node:fs";
import { join } from "node:path";
const { TokenStore } = await import(${JSON.stringify(distUrl)});
const [mode, tokenPath, options, ...rest] = process.argv.slice(2);
const store = new TokenStore(tokenPath, JSON.parse(options));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
if (mode === "idle") { process.send("ready"); setInterval(() => {}, 1000); }
if (mode === "crash") await store.withLock(async () => { process.kill(process.pid, "SIGKILL"); await sleep(10_000); });
if (mode === "hold") await store.withLock(async () => {
  await fs.writeFile(rest[0], "in"); await sleep(Number(rest[1])); await fs.writeFile(rest[0], "out");
});
if (mode === "count") {
  const [dir, times] = rest;
  for (let i = 0; i < Number(times); i += 1) {
    await store.withLock(async () => {
      const marker = await fs.open(join(dir, "active"), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY).catch(() => null);
      if (!marker) await fs.appendFile(join(dir, "violations"), "x");
      const n = Number(await fs.readFile(join(dir, "counter"), "utf8").catch(() => "0"));
      await sleep(5);
      await fs.writeFile(join(dir, "counter"), String(n + 1));
      if (marker) { await marker.close(); await fs.unlink(join(dir, "active")); }
    });
  }
}
`);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const children = [];

function spawnChild(args, { ipc = false } = {}) {
  const child = spawn(process.execPath, [childScript, ...args], { stdio: ["ignore", "inherit", "inherit", ...(ipc ? ["ipc"] : [])] });
  children.push(child);
  const exited = new Promise((done) => child.on("exit", (code, signal) => done({ code, signal })));
  return { child, exited };
}

async function liveChildPid() {
  const { child } = spawnChild(["idle", join(root, "unused"), "{}"], { ipc: true });
  await new Promise((done) => child.once("message", done));
  return child.pid;
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((done) => child.on("exit", done));
  return child.pid;
}

let caseCount = 0;
async function newCase(options = {}) {
  caseCount += 1;
  const dir = join(root, `case-${caseCount}`);
  await fs.mkdir(dir);
  const tokenPath = join(dir, "tokens.json");
  return { dir, tokenPath, lockPath: `${tokenPath}.lock`, store: new TokenStore(tokenPath, { ...FAST, ...options }) };
}

async function plantLock(lockPath, content, ageMs = 0) {
  await fs.writeFile(lockPath, content, { mode: 0o600 });
  const then = new Date(Date.now() - ageMs);
  await fs.utimes(lockPath, then, then);
}

const exists = (path) => fs.access(path).then(() => true, () => false);
const owner = (pid, extra = {}) => `${JSON.stringify({ pid, host: hostname(), nonce: "planted", acquired_at: new Date().toISOString(), ...extra })}\n`;

// Collect what the store logs when it removes a lock.
const logged = [];
const originalError = console.error;
console.error = (...args) => logged.push(args.join(" "));

async function takesOverQuickly({ lockPath, store }, why) {
  const started = Date.now();
  assert.equal(await store.withLock(async () => "ran"), "ran", why);
  const took = Date.now() - started;
  assert.ok(took < QUICK_MS, `${why}: took ${took}ms`);
  assert.equal(await exists(lockPath), false, `${why}: lock released afterwards`);
}

async function keepsWaiting({ lockPath, store }, content, why) {
  await assert.rejects(store.withLock(async () => "ran"), /Timed out waiting for token lock/, why);
  assert.equal(await fs.readFile(lockPath, "utf8"), content, `${why}: lock left untouched`);
}

try {
  // 1. Holder process no longer exists.
  {
    const c = await newCase();
    await plantLock(c.lockPath, owner(await deadPid()));
    await takesOverQuickly(c, "dead holder");
    assert.match(logged.at(-1), /no longer exists/);
  }

  // 2. Same, in the "<pid>\n<time>\n" format older versions wrote.
  {
    const c = await newCase();
    await plantLock(c.lockPath, `${await deadPid()}\n${new Date().toISOString()}\n`);
    await takesOverQuickly(c, "dead holder, old lock format");
  }

  // 3. A live holder with a fresh heartbeat keeps its lock.
  {
    const c = await newCase({ timeoutMs: 500 });
    const content = owner(await liveChildPid());
    await plantLock(c.lockPath, content);
    await keepsWaiting(c, content, "live holder");
  }

  // 4. A live PID whose heartbeat stopped (hung, or a dead holder's PID reused).
  {
    const c = await newCase();
    await plantLock(c.lockPath, owner(await liveChildPid()), OLD_MS);
    await takesOverQuickly(c, "live PID without heartbeat");
    assert.match(logged.at(-1), /no heartbeat/);
  }

  // 5. An empty lock file is being written right now unless it is old.
  {
    const fresh = await newCase({ timeoutMs: 300 });
    await plantLock(fresh.lockPath, "");
    await keepsWaiting(fresh, "", "fresh empty lock");
    const old = await newCase();
    await plantLock(old.lockPath, "", OLD_MS);
    await takesOverQuickly(old, "old empty lock");
  }

  // 6. Left by an earlier process that had this process's PID.
  {
    const c = await newCase();
    await plantLock(c.lockPath, owner(process.pid, { nonce: "not-held-here" }));
    await takesOverQuickly(c, "own PID, unknown nonce");
    assert.match(logged.at(-1), /earlier process with this PID/);
    const legacy = await newCase();
    await plantLock(legacy.lockPath, `${process.pid}\n${new Date().toISOString()}\n`);
    await takesOverQuickly(legacy, "own PID, old lock format");
  }

  // 7. Another machine's holder: its PID can't be checked, only its heartbeat.
  {
    const fresh = await newCase({ timeoutMs: 300 });
    const content = owner(await deadPid(), { host: "some-other-machine" });
    await plantLock(fresh.lockPath, content);
    await keepsWaiting(fresh, content, "other host, fresh");
    const old = await newCase();
    await plantLock(old.lockPath, owner(await deadPid(), { host: "some-other-machine" }), OLD_MS);
    await takesOverQuickly(old, "other host, no heartbeat");
  }

  // 8. A real crash: a process is killed while it holds the lock.
  {
    const c = await newCase();
    const { exited } = spawnChild(["crash", c.tokenPath, JSON.stringify(FAST)]);
    const result = await exited;
    assert.ok(result.signal === "SIGKILL" || result.code !== 0, "the holder was killed, it did not exit cleanly");
    assert.equal(await exists(c.lockPath), true, "crash leaves the lock behind");
    await takesOverQuickly(c, "after a crash");
  }

  // 9. The heartbeat protects a holder that takes longer than staleMs.
  {
    const c = await newCase({ timeoutMs: 15_000 });
    const marker = join(c.dir, "marker");
    spawnChild(["hold", c.tokenPath, JSON.stringify(FAST), marker, String(FAST.staleMs * 2)]);
    while ((await fs.readFile(marker, "utf8").catch(() => "")) !== "in") await sleep(10);
    const started = Date.now();
    const seen = await c.store.withLock(() => fs.readFile(marker, "utf8"));
    assert.equal(seen, "out", "waited for the slow holder instead of taking over");
    assert.ok(Date.now() - started > FAST.staleMs, "waited past staleMs while the holder worked");
  }

  // 10. Mutual exclusion across processes.
  {
    const c = await newCase();
    const runs = Array.from({ length: 4 }, () =>
      spawnChild(["count", c.tokenPath, JSON.stringify({ ...FAST, timeoutMs: 20_000 }), c.dir, "10"]).exited);
    for (const result of await Promise.all(runs)) assert.equal(result.code, 0);
    assert.equal(await fs.readFile(join(c.dir, "counter"), "utf8"), "40");
    assert.equal(await exists(join(c.dir, "violations")), false, "no two processes inside at once");
  }

  // 11. Mutual exclusion within one process, across store instances.
  {
    const c = await newCase();
    const other = new TokenStore(c.tokenPath, FAST);
    let active = 0;
    let maxActive = 0;
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? other : c.store).withLock(async () => {
      active += 1; maxActive = Math.max(maxActive, active); await sleep(5); active -= 1;
    })));
    assert.equal(maxActive, 1);
  }

  // 12. A holder whose lock was taken over neither removes the new owner's lock
  //     nor keeps it alive with its own heartbeat.
  {
    const c = await newCase();
    const foreign = owner(4_242_424, { nonce: "new-owner" });
    await c.store.withLock(async () => {
      await plantLock(c.lockPath, foreign, OLD_MS);
      await sleep(FAST.heartbeatMs * 4);
      assert.ok(Date.now() - (await fs.stat(c.lockPath)).mtimeMs > OLD_MS / 2, "heartbeat left the new owner's lock alone");
    });
    assert.equal(await fs.readFile(c.lockPath, "utf8"), foreign);
  }

  // 13. While held: owner-only file, owner recorded, heartbeat refreshes mtime.
  {
    const c = await newCase();
    await c.store.withLock(async () => {
      if (process.platform !== "win32") assert.equal((await fs.stat(c.lockPath)).mode & 0o777, 0o600);
      const recorded = JSON.parse(await fs.readFile(c.lockPath, "utf8"));
      assert.equal(recorded.pid, process.pid);
      assert.equal(recorded.host, hostname());
      const then = new Date(Date.now() - OLD_MS);
      await fs.utimes(c.lockPath, then, then);
      await sleep(FAST.heartbeatMs * 4);
      assert.ok(Date.now() - (await fs.stat(c.lockPath)).mtimeMs < OLD_MS / 2, "heartbeat refreshes mtime");
    });
    assert.equal(await exists(c.lockPath), false);
  }

  // 14. Windows can report a transient EPERM while the lock file is created or
  //     removed. It is retried, and one that never clears is reported as such.
  //     Simulated, so the path is covered on every platform.
  {
    const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const realOpen = fs.open;
    const eperm = () => Object.assign(new Error("EPERM: operation not permitted, open"), { code: "EPERM" });
    Object.defineProperty(process, "platform", { ...realPlatform, value: "win32" });
    try {
      const c = await newCase();
      let failures = 3;
      fs.open = (path, ...rest) => (String(path) === c.lockPath && failures-- > 0 ? Promise.reject(eperm()) : realOpen(path, ...rest));
      assert.equal(await c.store.withLock(async () => "ran"), "ran", "transient EPERM is retried");
      assert.ok(failures <= 0, "the simulated EPERM was hit");
      assert.equal(await exists(c.lockPath), false);

      const stuck = await newCase({ timeoutMs: 300 });
      let attempts = 0;
      fs.open = (path, ...rest) => {
        if (String(path) !== stuck.lockPath) return realOpen(path, ...rest);
        attempts += 1;
        return Promise.reject(eperm());
      };
      await assert.rejects(stuck.store.withLock(async () => "ran"), /Token lock is unavailable/, "persistent EPERM is reported");
      assert.ok(attempts < 100, `retries are paced, not a busy loop (${attempts} attempts)`);
    } finally {
      fs.open = realOpen;
      Object.defineProperty(process, "platform", realPlatform);
    }
  }

  console.log(JSON.stringify({ ok: true, suite: "token-lock", cases: 14, lockDirs: caseCount }, null, 2));
} finally {
  console.error = originalError;
  for (const child of children) child.kill("SIGKILL");
  await fs.rm(root, { recursive: true, force: true });
}
