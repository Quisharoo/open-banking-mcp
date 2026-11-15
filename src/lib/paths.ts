import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const APP_DIR = "open-banking-mcp";

/**
 * Config dir, evaluated at call time: `$OBMCP_HOME` (used as the dir itself),
 * else `$XDG_CONFIG_HOME/open-banking-mcp` (absolute paths only, per the XDG
 * spec), else `~/.config/open-banking-mcp`.
 */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OBMCP_HOME?.trim();
  if (override) return resolve(override);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), APP_DIR);
}

export function storePath(dir: string = configDir()): string {
  return join(dir, "store.json");
}

export function keyPath(dir: string = configDir()): string {
  return join(dir, "key");
}

export function configPath(dir: string = configDir()): string {
  return join(dir, "config.json");
}

/** State of an in-progress `connect --start`; removed by `connect --finish`. */
export function pendingConnectPath(dir: string = configDir()): string {
  return join(dir, "pending-connect.json");
}
