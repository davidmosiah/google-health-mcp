import { constants, promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname } from "node:path";
import type { GoogleHealthTokenSet } from "../types.js";

const LOG_PREFIX = "[google-health-mcp]";

/**
 * Timing of the cross-process token lock. A refresh holds it for one request to
 * Google's token endpoint: at most 3 attempts and about 3.5 s of backoff.
 */
export interface TokenLockOptions {
  /** How often a waiter looks at the lock again. */
  retryMs: number;
  /** How long a waiter waits before giving up. Must be longer than staleMs. */
  timeoutMs: number;
  /** A lock whose heartbeat is older than this is abandoned, whoever holds it. */
  staleMs: number;
  /** How often the holder refreshes the lock file's modification time. */
  heartbeatMs: number;
}

const DEFAULT_LOCK_OPTIONS: TokenLockOptions = {
  retryMs: 250,
  timeoutMs: 15_000,
  staleMs: 10_000,
  heartbeatMs: 2_000
};

/** Who holds the lock, as recorded in the lock file. */
interface LockOwner {
  pid: number;
  host?: string;
  nonce?: string;
}

/** Locks this process holds or is acquiring, to tell them apart from a reused PID's. */
const heldNonces = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Windows can report a transient EPERM while a lock file is being created or
 * removed by another process. That means "busy", not "abandoned".
 */
function isWindowsBusy(error: unknown): boolean {
  return process.platform === "win32" && errorCode(error) === "EPERM";
}

function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseOwner(text: string): LockOwner | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const data = JSON.parse(trimmed) as unknown;
    if (isPid(data)) return { pid: data };
    if (!data || typeof data !== "object") return null;
    const record = data as Record<string, unknown>;
    if (!isPid(record.pid)) return null;
    return {
      pid: record.pid,
      host: typeof record.host === "string" ? record.host : undefined,
      nonce: typeof record.nonce === "string" ? record.nonce : undefined
    };
  } catch {
    // Format written by earlier versions: "<pid>\n<ISO time>\n".
    const pid = Number(trimmed.split("\n")[0]);
    return isPid(pid) ? { pid } : null;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return errorCode(error) !== "ESRCH";
  }
}

export class TokenStore {
  private readonly lock: TokenLockOptions;

  constructor(private readonly tokenPath: string, lockOptions: Partial<TokenLockOptions> = {}) {
    this.lock = { ...DEFAULT_LOCK_OPTIONS, ...lockOptions };
  }

  private get lockPath(): string {
    return `${this.tokenPath}.lock`;
  }

  async read(): Promise<GoogleHealthTokenSet | null> {
    try {
      const text = await fs.readFile(this.tokenPath, "utf8");
      return JSON.parse(text) as GoogleHealthTokenSet;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async write(tokens: GoogleHealthTokenSet): Promise<void> {
    await fs.mkdir(dirname(this.tokenPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.tokenPath}.tmp-${process.pid}`;
    await fs.writeFile(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.tokenPath);
    await fs.chmod(this.tokenPath, 0o600).catch(() => undefined);
  }

  async clear(): Promise<void> {
    await fs.unlink(this.tokenPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }

  /**
   * Runs fn while holding a lock shared by every server process using this token
   * file. Unlike the wellness-profile lock, this one is taken over when its holder
   * is gone: a process killed mid-refresh (the client quit, a crash) would otherwise
   * block every later refresh until someone deleted the file by hand. Taking over
   * is safe here because a refresh is idempotent and token writes are atomic, so
   * the worst case of a wrong takeover is one extra refresh request.
   *
   * A lock is abandoned when its process no longer exists on this machine, or when
   * its heartbeat stopped for staleMs (which also covers a dead holder whose PID
   * was reused, and holders on another machine). A live holder keeps its lock.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(dirname(this.lockPath), { recursive: true, mode: 0o700 });
    const nonce = randomUUID();
    const content = `${JSON.stringify({ pid: process.pid, host: hostname(), nonce, acquired_at: new Date().toISOString() })}\n`;
    const start = Date.now();
    heldNonces.add(nonce);

    try {
      for (;;) {
        const attempt = await this.tryAcquire(content);
        if (attempt === "acquired") break;
        if (Date.now() - start > this.lock.timeoutMs) {
          // A Windows EPERM that never cleared is a real permission problem.
          if (attempt === "busy") {
            throw new Error(`Token lock is unavailable: ${this.lockPath}. Check local file access before retrying.`);
          }
          throw new Error(
            `Timed out waiting for token lock: ${this.lockPath}. Another Google Health MCP process is still refreshing the sign-in.`
          );
        }
        if (attempt === "held" && (await this.removeIfAbandoned())) continue;
        await sleep(this.lock.retryMs);
      }

      const heartbeat = setInterval(() => void this.beat(content), this.lock.heartbeatMs);
      heartbeat.unref();
      try {
        return await fn();
      } finally {
        clearInterval(heartbeat);
        await this.releaseIfOwned(content);
      }
    } finally {
      heldNonces.delete(nonce);
    }
  }

  /**
   * Creates the lock file: "held" while another holder has it, "busy" on a
   * transient Windows EPERM. The file is closed again right away, so nothing keeps
   * it open while the lock is held.
   */
  private async tryAcquire(content: string): Promise<"acquired" | "held" | "busy"> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(this.lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    } catch (error) {
      if (errorCode(error) === "EEXIST") return "held";
      if (isWindowsBusy(error)) return "busy";
      throw error;
    }
    try {
      await handle.writeFile(content);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await fs.unlink(this.lockPath).catch(() => undefined);
      throw error;
    }
    await handle.close().catch(() => undefined);
    return "acquired";
  }

  /** Refreshes the heartbeat, but only on a lock that is still this holder's. */
  private async beat(content: string): Promise<void> {
    try {
      if ((await fs.readFile(this.lockPath, "utf8")) !== content) return;
      const now = new Date();
      await fs.utimes(this.lockPath, now, now);
    } catch {
      // The lock is gone or busy: nothing to refresh.
    }
  }

  /** Why the lock is abandoned, or null while its holder may still be working. */
  private abandonedReason(owner: LockOwner | null, ageMs: number): string | null {
    if (ageMs > this.lock.staleMs) return `no heartbeat for ${Math.round(ageMs / 1000)}s`;
    // Empty or unreadable: being written right now, so only its age can tell.
    if (!owner) return null;
    if (owner.host && owner.host !== hostname()) return null;
    if (owner.pid === process.pid) {
      return owner.nonce && heldNonces.has(owner.nonce) ? null : "left by an earlier process with this PID";
    }
    return processIsAlive(owner.pid) ? null : `process ${owner.pid} no longer exists`;
  }

  /** Removes an abandoned lock. True when the lock is gone and worth retrying now. */
  private async removeIfAbandoned(): Promise<boolean> {
    let reason: string | null;
    try {
      const { mtimeMs } = await fs.stat(this.lockPath);
      const text = await fs.readFile(this.lockPath, "utf8");
      reason = this.abandonedReason(parseOwner(text), Date.now() - mtimeMs);
      if (!reason) return false;

      // Remove it only if it is still the same lock with no newer heartbeat: another
      // waiter may have replaced it, or its holder may have just written one. The
      // check and the unlink are not one atomic step: in the window between them, a
      // lock that was just released and taken again could be removed. That costs one
      // extra refresh, never a torn token file.
      const again = await fs.stat(this.lockPath);
      if (again.mtimeMs !== mtimeMs || (await fs.readFile(this.lockPath, "utf8")) !== text) return false;
      await fs.unlink(this.lockPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return true;
      if (isWindowsBusy(error)) return false;
      throw error;
    }
    console.error(`${LOG_PREFIX} removed an abandoned token lock (${reason}): ${this.lockPath}`);
    return true;
  }

  private async releaseIfOwned(content: string): Promise<void> {
    // If a waiter judged this lock abandoned (say the machine slept mid-refresh) and
    // took it over, the file now belongs to that waiter: leave it alone.
    const current = await fs.readFile(this.lockPath, "utf8").catch(() => null);
    if (current === content) await fs.unlink(this.lockPath).catch(() => undefined);
  }
}
