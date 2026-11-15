import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { isConfigError, loadConfig } from "../lib/config.js";
import type { Config } from "../lib/config.js";
import { configDir, keyPath, pendingConnectPath, storePath } from "../lib/paths.js";
import { createEnableBankingClient } from "../lib/enable-banking/client.js";
import { CONSENT_EXPIRING_DAYS, safeBankFailure } from "../lib/banking/reader.js";
import type { BankApi } from "../lib/banking/reader.js";
import { FileStore, StoreError } from "../lib/store/file.js";
import type { Store } from "../lib/store/types.js";
import { configErrorResult, LOCAL_SUBJECT } from "./connect.js";

export type CheckName =
  | "config"
  | "key"
  | "store"
  | "permissions"
  | "connection"
  | "consent"
  | "bank_reachable";

export interface Check {
  name: CheckName;
  ok: boolean;
  code?: string;
  message?: string;
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  config_dir: string;
  checks: Check[];
  consent_expires_at: string | null;
}

export interface DoctorDeps {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  loadConfig?: typeof loadConfig;
  /** Builds the bank client from config; injectable so tests never hit the network. */
  bank?: (config: Config) => Pick<BankApi, "getSession">;
  /** Opens the store read-only (never creates the key). */
  openStore?: (dir: string) => Promise<Store>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const CONNECT = "obmcp connect";

function readVersion(): string {
  try {
    const url = new URL("../../package.json", import.meta.url);
    return (JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}

async function mode(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mode & 0o777;
  } catch {
    return null;
  }
}

/** Single-quotes a path for POSIX shells. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Stat-only, so it never blocks the connection checks. */
async function permissionsCheck(dir: string): Promise<Check> {
  let bad = false;
  const dirMode = await mode(dir);
  if (dirMode !== null && dirMode !== 0o700) bad = true;
  const files: string[] = [];
  for (const file of [keyPath(dir), storePath(dir), pendingConnectPath(dir)]) {
    const m = await mode(file);
    if (m === null) continue;
    files.push(file);
    if (m !== 0o600) bad = true;
  }
  if (!bad) return { name: "permissions", ok: true };
  return {
    name: "permissions",
    ok: false,
    code: "insecure_permissions",
    message: "The config directory or its files are accessible to other users.",
    fix: `chmod 700 ${shellQuote(dir)}${files.length ? ` && chmod 600 ${files.map(shellQuote).join(" ")}` : ""}`,
  };
}

function storeFix(error: StoreError, dir: string): string {
  switch (error.code) {
    case "key_missing":
      return `Restore the key file to ${keyPath(dir)}; if it is lost, move store.json aside and run \`obmcp connect\` (labels and rules will be lost).`;
    case "key_invalid":
      return `The key file ${keyPath(dir)} is malformed; restore it from backup.`;
    case "key_mismatch":
      return `The key does not match ${storePath(dir)}; restore the matching key file to ${keyPath(dir)}.`;
    default:
      return `Restore ${storePath(dir)} from backup, or move it aside and run \`obmcp connect\` (labels and rules will be lost).`;
  }
}

export async function runDoctor(deps: DoctorDeps = {}): Promise<DoctorReport> {
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))().getTime();
  const dir = configDir(env);
  const checks: Check[] = [];
  const failed = new Map<CheckName, Check>();
  const push = (check: Check) => {
    checks.push(check);
    if (!check.ok) failed.set(check.name, check);
  };
  const skip = (name: CheckName, because: CheckName) =>
    push({
      name,
      ok: false,
      code: "skipped",
      message: `Skipped because the ${because} check failed.`,
      fix: failed.get(because)?.fix,
    });

  // config
  const config = (deps.loadConfig ?? loadConfig)(env);
  if (isConfigError(config)) {
    const { code, message, fix } = configErrorResult(config);
    push({ name: "config", ok: false, code, message, fix });
  } else {
    push({ name: "config", ok: true });
  }

  // key + store: open read-only; a fresh install has neither file.
  const fresh = (await mode(keyPath(dir))) === null && (await mode(storePath(dir))) === null;
  let store: Store | undefined;
  let keyError: StoreError | undefined;
  let storeError: StoreError | undefined;
  let otherError = false;
  if (!fresh) {
    try {
      store = await (deps.openStore ?? ((d) => FileStore.open(d, { createKey: false })))(dir);
    } catch (error) {
      if (error instanceof StoreError) {
        if (error.code === "key_missing" || error.code === "key_invalid") keyError = error;
        else storeError = error;
      } else otherError = true;
    }
  }
  if (keyError)
    push({
      name: "key",
      ok: false,
      code: keyError.code,
      message: keyError.message,
      fix: storeFix(keyError, dir),
    });
  else push({ name: "key", ok: true });

  if (keyError) skip("store", "key");
  else if (storeError)
    push({
      name: "store",
      ok: false,
      code: storeError.code,
      message: storeError.message,
      fix: storeFix(storeError, dir),
    });
  else if (otherError)
    push({
      name: "store",
      ok: false,
      code: "store_failed",
      message: "The local store could not be opened.",
      fix: `Check permissions on ${dir}.`,
    });
  else push({ name: "store", ok: true });

  // permissions: reported on its own; it never causes later checks to skip.
  push(await permissionsCheck(dir));

  // connection
  let consentExpiresAt: string | null = null;
  let sessionId: string | undefined;
  if (failed.has("store")) skip("connection", "store");
  else {
    let connection: Awaited<ReturnType<Store["getConnection"]>> = null;
    let readFailed = false;
    try {
      connection = store ? await store.getConnection(LOCAL_SUBJECT) : null;
    } catch {
      readFailed = true;
    }
    if (readFailed)
      push({
        name: "connection",
        ok: false,
        code: "store_failed",
        message: "The saved bank connection could not be read from the local store.",
        fix: `Check that ${storePath(dir)} is readable and writable by you, then rerun \`obmcp doctor\`.`,
      });
    else if (!connection)
      push({
        name: "connection",
        ok: false,
        code: "not_connected",
        message: "No bank is connected.",
        fix: CONNECT,
      });
    else {
      consentExpiresAt = connection.consentExpiresAt;
      sessionId = connection.sessionId;
      push({ name: "connection", ok: true });
    }
  }

  // consent
  if (failed.has("connection")) skip("consent", "connection");
  else if (consentExpiresAt === null)
    push({
      name: "consent",
      ok: true,
      code: "unknown_expiry",
      message: "The bank did not report a consent expiry.",
    });
  else {
    const remaining = Date.parse(consentExpiresAt) - now;
    if (remaining <= 0)
      push({
        name: "consent",
        ok: false,
        code: "consent_expired",
        message: "Bank consent has expired.",
        fix: CONNECT,
      });
    else if (remaining <= CONSENT_EXPIRING_DAYS * DAY_MS)
      push({
        name: "consent",
        ok: true,
        code: "expiring_soon",
        message: `Bank consent expires within ${CONSENT_EXPIRING_DAYS} days.`,
        fix: CONNECT,
      });
    else push({ name: "consent", ok: true });
  }

  // bank_reachable
  if (failed.has("config")) skip("bank_reachable", "config");
  else if (failed.has("connection")) skip("bank_reachable", "connection");
  else if (!sessionId || isConfigError(config)) skip("bank_reachable", "connection");
  else {
    try {
      const client = (deps.bank ?? createEnableBankingClient)(config);
      await client.getSession(sessionId);
      push({ name: "bank_reachable", ok: true });
    } catch (error) {
      const failure = safeBankFailure(error);
      push({
        name: "bank_reachable",
        ok: false,
        code: failure.code,
        message: failure.message,
        fix:
          failure.code === "consent_expired"
            ? CONNECT
            : "Check your network, applicationId and private key, then retry `obmcp doctor`.",
      });
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    version: readVersion(),
    config_dir: dir,
    checks,
    consent_expires_at: consentExpiresAt,
  };
}

export interface DoctorCliDeps extends DoctorDeps {
  out: (text: string) => void;
}

/** Prints the report as JSON; returns the exit code. */
export async function doctorCommand(deps: DoctorCliDeps): Promise<number> {
  const report = await runDoctor(deps);
  deps.out(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

