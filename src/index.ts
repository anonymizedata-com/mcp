#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AnonymizeDataClient, type AnonymizeDataClientOptions } from "./client.js";
import { registerAnonymizeDataTools } from "./tools.js";

export function createAnonymizeDataMcpServer(
  clientOptions?: AnonymizeDataClientOptions
): McpServer {
  const server = new McpServer({
    name: "@anonymizedata/mcp",
    version: "0.1.0",
  });
  const client = new AnonymizeDataClient(clientOptions);
  registerAnonymizeDataTools(server, client);
  return server;
}

async function main(): Promise<void> {
  const server = createAnonymizeDataMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function isExecutedDirectly(): boolean {
  if (typeof process === "undefined" || !process.argv[1]) {
    return false;
  }
  try {
    const entryPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryPath === selfPath;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    process.stderr.write(
      `[@anonymizedata/mcp] Fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  });
}
