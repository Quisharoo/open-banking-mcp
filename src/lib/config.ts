import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { configDir, configPath } from "./paths.js";

export interface Config {
  applicationId: string;
  privateKeyPem: string;
  country: string;
  bankName: string;
  redirectUrl: string;
}

export interface ConfigError {
  code: "not_configured" | "config_invalid";
  /** Names of missing settings (`applicationId`, `privateKey`). Empty for `config_invalid`. */
  missing: string[];
  /** One instruction an agent can follow to repair the problem. */
  fix: string;
}

const DEFAULT_COUNTRY = "IE";
const DEFAULT_BANK = "Revolut";
// Enable Banking appears to require https redirects. A localhost https URL
// means the browser fails to load the page, but the auth code never reaches a
// third party; the user pastes the URL from the address bar.
const DEFAULT_REDIRECT_URL = "https://localhost/obmcp-callback";

interface FileConfig {
  applicationId?: string;
  privateKeyPath?: string;
  country?: string;
  bankName?: string;
  redirectUrl?: string;
}

/**
 * Loads configuration. Sources, highest first: environment variables, then
 * `config.json` in the config dir. Reads files synchronously (CLI use).
 * Never includes private key content in the returned error.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config | ConfigError {
  const dir = configDir(env);
  const file = configPath(dir);

  const parsed = readFileConfig(file);
  if (parsed === "invalid") {
    return {
      code: "config_invalid",
      missing: [],
      fix: `Fix ${file}: it must contain valid JSON (an object with applicationId, privateKeyPath, and optionally country, bankName, redirectUrl).`,
    };
  }
  const fileConfig = parsed ?? {};

  const applicationId = clean(env.ENABLE_BANKING_APPLICATION_ID) ?? clean(fileConfig.applicationId);
  const key = readPrivateKey(env, fileConfig, dir);
  const privateKeyPem = typeof key === "string" ? key : null;

  const missing: string[] = [];
  if (!applicationId) missing.push("applicationId");
  if (!privateKeyPem) missing.push("privateKey");
  if (!applicationId || !privateKeyPem) {
    const fixes: string[] = [];
    if (!applicationId) fixes.push(`set applicationId in ${file} (or ENABLE_BANKING_APPLICATION_ID)`);
    if (key && typeof key === "object")
      fixes.push(
        `make ${key.unreadable} readable (it must hold the PEM private key) or fix ${
          key.source === "env" ? "ENABLE_BANKING_PRIVATE_KEY_PATH" : `privateKeyPath in ${file}`
        }`,
      );
    else if (!privateKeyPem) fixes.push(`set privateKeyPath in ${file} (or ENABLE_BANKING_PRIVATE_KEY_PATH)`);
    const fix = fixes.join("; ");
    return {
      code: "not_configured",
      missing,
      fix: `${fix.charAt(0).toUpperCase()}${fix.slice(1)}.`,
    };
  }

  return {
    applicationId,
    privateKeyPem,
    country: clean(env.OBMCP_COUNTRY) ?? clean(fileConfig.country) ?? DEFAULT_COUNTRY,
    bankName: clean(env.OBMCP_BANK) ?? clean(fileConfig.bankName) ?? DEFAULT_BANK,
    redirectUrl: clean(fileConfig.redirectUrl) ?? DEFAULT_REDIRECT_URL,
  };
}

export function isConfigError(value: Config | ConfigError): value is ConfigError {
  return "code" in value;
}

function readFileConfig(file: string): FileConfig | "invalid" | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return "invalid";
    return value as FileConfig;
  } catch {
    return "invalid";
  }
}

/**
 * The PEM, `null` when no key is configured, or the resolved path when a
 * configured key file is missing, unreadable or empty.
 */
function readPrivateKey(
  env: NodeJS.ProcessEnv,
  fileConfig: FileConfig,
  dir: string,
): string | null | { unreadable: string; source: "env" | "file" } {
  const inline = clean(env.ENABLE_BANKING_PRIVATE_KEY_PEM);
  if (inline) return normalizePem(inline);

  // `privateKeyPath` may be relative: relative paths resolve against the config
  // directory (not the cwd); a leading `~/` expands to the home directory.
  const envPath = clean(env.ENABLE_BANKING_PRIVATE_KEY_PATH);
  const filePath = clean(fileConfig.privateKeyPath);
  const source = envPath ? "env" : filePath ? "file" : null;
  if (!source) return null;
  const path = resolveKeyPath((envPath ?? filePath) as string, dir);

  try {
    const pem = readFileSync(path, "utf8");
    if (pem.trim()) return normalizePem(pem);
  } catch {
    // Fall through: report the resolved path, never the file content.
  }
  return { unreadable: path, source };
}

function resolveKeyPath(value: string, dir: string): string {
  if (value === "~" || value.startsWith("~/")) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(dir, value);
}

function normalizePem(value: string): string {
  const normalized = value.replace(/\\n/g, "\n").trim();
  return `${normalized}\n`;
}

function clean(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}
