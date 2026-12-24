import { timingSafeEqual } from "node:crypto";

/**
 * Guards for the optional HTTP transport. The /mcp endpoint returns health
 * data, so it must not be reachable by anything that can merely open a socket
 * to the port (another host on the network, or a web page using DNS rebinding).
 */
export interface HttpGuardConfig {
  host: string;
  port: number;
  /** Bearer token required on /mcp. Undefined means no token check. */
  authToken?: string;
  /** Lower-cased `host:port` values accepted in the Host header. */
  allowedHosts: string[];
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Build the guard config from the environment.
 *
 * @throws when binding to a non-loopback address without an auth token,
 *   because that would expose health data to the network unauthenticated.
 */
export function buildHttpGuardConfig(env: Record<string, string | undefined>): HttpGuardConfig {
  const host = env.GOOGLE_HEALTH_MCP_HOST?.trim() || "127.0.0.1";
  const port = Number(env.GOOGLE_HEALTH_MCP_PORT ?? 3000);
  const authToken = env.GOOGLE_HEALTH_MCP_AUTH_TOKEN?.trim() || undefined;

  if (!isLoopbackHost(host) && !authToken) {
    throw new Error(
      `Refusing to serve health data on non-loopback host ${host} without authentication. ` +
      "Set GOOGLE_HEALTH_MCP_AUTH_TOKEN to a long random value (clients send it as `Authorization: Bearer <token>`), " +
      "or bind to 127.0.0.1."
    );
  }
  if (authToken && authToken.length < 32) {
    throw new Error("GOOGLE_HEALTH_MCP_AUTH_TOKEN must be at least 32 characters.");
  }

  const extra = (env.GOOGLE_HEALTH_MCP_ALLOWED_HOSTS ?? "")
    .split(/[ ,]+/)
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const defaults = isLoopbackHost(host)
    ? [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]
    : [`${host.toLowerCase()}:${port}`];

  return { host, port, authToken, allowedHosts: [...new Set([...defaults, ...extra])] };
}

/** Host header check against DNS rebinding. */
export function isAllowedHostHeader(hostHeader: string | undefined, config: HttpGuardConfig): boolean {
  if (!hostHeader) return false;
  return config.allowedHosts.includes(hostHeader.trim().toLowerCase());
}

/** Constant-time bearer token check. Always true when no token is configured. */
export function isAuthorized(authorizationHeader: string | undefined, config: HttpGuardConfig): boolean {
  if (!config.authToken) return true;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader ?? "");
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  const expected = Buffer.from(config.authToken);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
