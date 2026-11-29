#!/usr/bin/env node
import { localHttpHost, formatLocalHttpOrigin } from "./services/local-http-host.js";
import cors from "cors";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SERVER_NAME, SERVER_VERSION } from "./constants.js";
import { runCliCommand } from "./cli/commands.js";
import { registerGoogleHealthPrompts } from "./prompts/google-health-prompts.js";
import { registerGoogleHealthResources } from "./resources/google-health-resources.js";
import { installClientSafeToolSchemas } from "./services/client-safe-json-schema.js";
import { buildHttpGuardConfig, isAllowedHostHeader, isAuthorized } from "./services/http-guard.js";
import { registerGoogleHealthTools } from "./tools/google-health-tools.js";

function createServer(): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION
  }, { maxToolInputElements: 10_000 });

  registerGoogleHealthTools(server);
  registerGoogleHealthResources(server);
  registerGoogleHealthPrompts(server);
  installClientSafeToolSchemas(server);
  return server;
}

async function runStdio(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function runHttp(): Promise<void> {
  const app = express();
  const configuredHost = process.env.GOOGLE_HEALTH_MCP_HOST ?? "127.0.0.1";
  const host = localHttpHost(configuredHost);
  const originHost = configuredHost.toLowerCase() === "localhost" ? "localhost" : host;
  const port = Number(process.env.GOOGLE_HEALTH_MCP_PORT ?? 3000);
  const allowedOrigin = process.env.GOOGLE_HEALTH_MCP_ALLOWED_ORIGIN ?? formatLocalHttpOrigin(originHost, port);
  // Binding is loopback-only (localHttpHost throws otherwise); the guard adds the
  // Host-header check against DNS rebinding and the optional bearer token.
  const guard = buildHttpGuardConfig({ ...process.env, GOOGLE_HEALTH_MCP_HOST: host });

  // Reject requests whose Host header is not ours (DNS rebinding) before doing any work.
  app.use((req, res, next) => {
    if (!isAllowedHostHeader(req.headers.host, guard)) {
      res.status(421).json({ error: "Host not allowed. Add it to GOOGLE_HEALTH_MCP_ALLOWED_HOSTS if intended." });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "1mb", inflate: false }));
  app.use(cors({ origin: allowedOrigin }));
  app.use("/mcp", (req, res, next) => {
    if (!isAuthorized(req.headers.authorization, guard)) {
      res.status(401).set("WWW-Authenticate", "Bearer").json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
      return;
    }
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, name: SERVER_NAME, version: SERVER_VERSION });
  });

  app.post("/mcp", async (req, res) => {
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    res.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP HTTP request failed:", error);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  app.listen(port, host, () => {
    console.error(`${SERVER_NAME} HTTP transport listening on ${formatLocalHttpOrigin(host, port)}/mcp`);
  });
}

const args = new Set(process.argv.slice(2));
let cliResult: number | undefined;

try {
  cliResult = await runCliCommand(process.argv.slice(2));
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exitCode = 1;
}

if (cliResult !== undefined) {
  process.exitCode = cliResult;
} else if (process.exitCode === undefined) {
  const transport = process.env.GOOGLE_HEALTH_MCP_TRANSPORT ?? (args.has("--http") ? "http" : "stdio");

  if (transport === "http") {
    await runHttp();
  } else {
    await runStdio();
  }
}
