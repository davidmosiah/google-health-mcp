import { constants, promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { GoogleHealthTokenSet } from "../types.js";

const LOCK_RETRY_MS = 250;
const LOCK_TIMEOUT_MS = 15_000;
/** A lock older than this is assumed abandoned; a token refresh takes seconds. */
const STALE_LOCK_MS = 120_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TokenStore {
  constructor(private readonly tokenPath: string) {}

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
   * Remove the lock file if its owner is gone (killed mid-refresh) or it is far
   * older than any refresh could take. Without this a crash leaves the lock
   * behind and every later call times out until the file is deleted by hand.
   *
   * @returns true when a stale lock was removed and acquisition should retry.
   */
  private async removeStaleLock(now = Date.now()): Promise<boolean> {
    let text: string;
    let mtimeMs: number;
    try {
      [text, { mtimeMs }] = await Promise.all([fs.readFile(this.lockPath, "utf8"), fs.stat(this.lockPath)]);
    } catch {
      return false; // Released between our open() and here; just retry normally.
    }
    const pid = Number.parseInt(text.split("\n")[0] ?? "", 10);
    // An empty file means the owner has not written its pid yet; trust it unless very old.
    const ownerGone = Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isProcessAlive(pid);
    if (!ownerGone && now - mtimeMs < STALE_LOCK_MS) return false;
    await fs.unlink(this.lockPath).catch(() => undefined);
    return true;
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(dirname(this.lockPath), { recursive: true, mode: 0o700 });
    const start = Date.now();
    let handle: fs.FileHandle | null = null;

    while (!handle) {
      try {
        handle = await fs.open(this.lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (await this.removeStaleLock()) continue;
        if (Date.now() - start > LOCK_TIMEOUT_MS) {
          throw new Error(`Timed out waiting for token lock: ${this.lockPath}`);
        }
        await sleep(LOCK_RETRY_MS);
      }
    }

    try {
      await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`);
      return await fn();
    } finally {
      await handle.close().catch(() => undefined);
      await fs.unlink(this.lockPath).catch(() => undefined);
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
