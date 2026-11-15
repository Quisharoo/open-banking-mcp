#!/usr/bin/env node
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { connectCommand } from "./cli/connect.js";
import { doctorCommand } from "./cli/doctor.js";
import { startStdioServer } from "./cli/mcp.js";

const USAGE = `Usage: obmcp <command>

Commands:
  connect [--paste] [--json]       Authorize your bank (interactive terminal)
  connect --start [--json]         Agent flow, step 1: print the bank authorization URL
  connect --finish '<url>' [--json]
                                   Agent flow, step 2: finish with the redirected URL
  mcp                              Run the MCP server over stdio
  doctor                           Check configuration (prints JSON)
  --help                           Show this help
`;

export function openInBrowser(url: string): Promise<void> {
  const cmd =
    process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
  if (!cmd) return Promise.reject(new Error("unknown platform"));
  return new Promise((resolve, reject) =>
    execFile(cmd, [url], (error) => (error ? reject(error) : resolve())),
  );
}

function readLine(): Promise<string> {
  const rl = createInterface({ input: process.stdin });
  return new Promise((resolve) => {
    rl.once("line", (line) => {
      rl.close();
      resolve(line);
    });
    rl.once("close", () => resolve(""));
  });
}

/** The stderr line for an unexpected failure. Only the message, never the stack. */
export function internalErrorLine(error: unknown): string {
  return `${JSON.stringify({
    code: "internal_error",
    message: error instanceof Error ? error.message : String(error),
    fix: "obmcp doctor",
  })}\n`;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "connect":
      return connectCommand(rest, {
        open: openInBrowser,
        readLine,
        isTTY: process.stdin.isTTY === true,
        out: (t) => process.stdout.write(t),
        err: (t) => process.stderr.write(t),
      });
    case "mcp":
      // Runs until stdin closes. Only JSON-RPC goes to stdout.
      await startStdioServer({
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
      });
      return 0;
    case "doctor":
      return doctorCommand({ out: (t) => process.stdout.write(t) });
    case "--help":
    case "-h":
    case undefined:
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(
        `${JSON.stringify({
          code: "unknown_command",
          message: `Unknown command: ${command}`,
          fix: "Run `obmcp --help`.",
        })}\n`,
      );
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // exitCode, not exit(): exiting immediately can truncate piped stdout.
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(internalErrorLine(error));
      process.exitCode = 1;
    });
}
