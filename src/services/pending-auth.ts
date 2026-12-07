import { promises as fs } from "node:fs";
import { dirname } from "node:path";

/**
 * Persists the PKCE verifier and state between `auth --print-url` and a later
 * `auth --code`. Each run generates a fresh verifier, so without this the code
 * from the printed URL can never be exchanged (Google answers invalid_grant).
 */
export interface PendingAuth {
  state: string;
  codeVerifier: string;
  createdAt: number;
}

/** Google authorization codes are short-lived; a stale verifier is useless. */
export const PENDING_AUTH_MAX_AGE_MS = 15 * 60 * 1000;

export function pendingAuthPath(tokenPath: string): string {
  return `${tokenPath}.pending-auth.json`;
}

export async function savePendingAuth(tokenPath: string, pending: Omit<PendingAuth, "createdAt">): Promise<void> {
  const path = pendingAuthPath(tokenPath);
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify({ ...pending, createdAt: Date.now() }), { mode: 0o600 });
  await fs.rename(tmp, path);
}

/** Returns the saved verifier if it exists and is fresh, otherwise null. */
export async function loadPendingAuth(tokenPath: string, now = Date.now()): Promise<PendingAuth | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(pendingAuthPath(tokenPath), "utf8")) as Partial<PendingAuth>;
    if (typeof parsed.state !== "string" || typeof parsed.codeVerifier !== "string" || typeof parsed.createdAt !== "number") {
      return null;
    }
    if (now - parsed.createdAt > PENDING_AUTH_MAX_AGE_MS) return null;
    return parsed as PendingAuth;
  } catch {
    return null;
  }
}

export async function clearPendingAuth(tokenPath: string): Promise<void> {
  await fs.unlink(pendingAuthPath(tokenPath)).catch(() => undefined);
}
