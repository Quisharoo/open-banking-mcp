import type { Readable, Writable } from "node:stream";
import { format } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { isConfigError, loadConfig } from "../lib/config.js";
import { configDir, keyPath, storePath } from "../lib/paths.js";
import { createEnableBankingClient } from "../lib/enable-banking/client.js";
import { enableBankingApi, type BankApi } from "../lib/banking/reader.js";
import {
  createMcpServer,
  createUnavailableMcpServer,
  type ToolFailure,
} from "../lib/mcp/tools.js";
import { MCP_ACCESS_SCOPE, MCP_CLASSIFICATION_SCOPE } from "../lib/mcp/scopes.js";
import { FileStore, StoreError } from "../lib/store/file.js";
import type { Store } from "../lib/store/types.js";
import { configErrorResult, LOCAL_SUBJECT } from "./connect.js";

/** The local user owns their data: bank reads plus classification writes. */
export const LOCAL_SCOPES = [MCP_ACCESS_SCOPE, MCP_CLASSIFICATION_SCOPE] as const;

export interface StdioIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

export type LocalStore = Store & { referenceKey(): Buffer };

/** Injectable for tests; defaults read the real config dir and Enable Banking. */
export interface StdioServerDeps {
  env?: NodeJS.ProcessEnv;
  loadConfig?: typeof loadConfig;
  openStore?: (dir: string) => Promise<LocalStore>;
  bank?: BankApi;
}

/** Store failure as a tool error. Fixes never delete data. */
export function storeFailure(error: unknown, dir: string): ToolFailure {
  if (error instanceof StoreError) {
    const fix =
      error.code === "key_missing"
        ? `Restore the key file at ${keyPath(dir)} from backup, or run \`obmcp doctor\`.`
        : error.code === "store_corrupt"
          ? `Restore ${storePath(dir)} from backup, or run \`obmcp doctor\`.`
          : `Restore the original key file at ${keyPath(dir)} from backup, or run \`obmcp doctor\`.`;
    return { code: error.code, message: error.message, fix };
  }
  return {
    code: "store_failed",
    message: "The local store could not be opened.",
    fix: `Check permissions on ${dir}, or run \`obmcp doctor\`.`,
  };
}

/**
 * Serves the MCP tools over stdio until stdin closes. Only JSON-RPC is
 * written to `stdout`; console.log/info/debug and all diagnostics go to
 * `stderr`. A missing config or unreadable store does not stop the server:
 * tools/list still works and tool calls return structured errors with a fix.
 */
export async function startStdioServer(
  io: StdioIo,
  deps: StdioServerDeps = {},
): Promise<void> {
  const log = (message: string) => io.stderr.write(`obmcp: ${message}\n`);
  const restoreConsole = redirectConsole(io.stderr);
  try {
    const env = deps.env ?? process.env;
    const config = (deps.loadConfig ?? loadConfig)(env);
    const dir = configDir(env);
    let store: LocalStore | undefined;
    let failure: ToolFailure | undefined;
    try {
      store = await (
        deps.openStore ?? ((path) => FileStore.open(path, { createKey: true }))
      )(dir);
    } catch (error) {
      // Only store-open failures become store errors; anything later throws.
      failure = storeFailure(error, dir);
      log(`${failure.code}: ${failure.message} Fix: ${failure.fix}`);
    }
    let server;
    if (store) {
      let bankUnavailable: ToolFailure | undefined;
      if (isConfigError(config)) {
        const { code, message, fix } = configErrorResult(config);
        bankUnavailable = { code, message, fix };
        log(`${code}: ${message} Fix: ${fix}`);
      }
      const bank =
        deps.bank ??
        (isConfigError(config) ? enableBankingApi : createEnableBankingClient(config));
      server = createMcpServer(
        LOCAL_SUBJECT,
        {
          store,
          refKey: store.referenceKey(),
          scopes: LOCAL_SCOPES,
          bankUnavailable,
        },
        bank,
      );
    } else {
      server = createUnavailableMcpServer(failure!);
    }

    const transport = new StdioServerTransport(io.stdin, io.stdout);
    const closed = new Promise<void>((resolve) => {
      server.onclose = resolve;
    });
    const shutdown = () => {
      void server.close();
    };
    io.stdin.once("end", shutdown);
    io.stdin.once("close", shutdown);
    io.stdout.on("error", shutdown);
    server.onerror = (error) => log(`transport error: ${error.message}`);
    await server.connect(transport);
    log("MCP server running on stdio.");
    await closed;
  } finally {
    restoreConsole();
  }
}

/** Points console.log/info/debug at `stream`; returns a restore function. */
function redirectConsole(stream: Writable) {
  const original = { log: console.log, info: console.info, debug: console.debug };
  const write = (...args: unknown[]) => {
    stream.write(`${format(...args)}\n`);
  };
  console.log = write;
  console.info = write;
  console.debug = write;
  return () => Object.assign(console, original);
}
