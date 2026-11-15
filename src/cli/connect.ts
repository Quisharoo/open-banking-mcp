import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";

import { isConfigError, loadConfig } from "../lib/config.js";
import type { Config, ConfigError } from "../lib/config.js";
import { configDir, pendingConnectPath } from "../lib/paths.js";
import {
  createSession,
  deleteSession,
  EnableBankingError,
  findAspsps,
  sessionConsentExpiry,
  startAuthorization,
} from "../lib/enable-banking/client.js";
import type {
  EnableBankingAspsp,
  EnableBankingAuthorizationResponse,
  EnableBankingSession,
} from "../lib/enable-banking/types.js";
import { ensurePrivateDir, FileStore, StoreError, writeAtomic } from "../lib/store/file.js";
import type { Store } from "../lib/store/types.js";

export const LOCAL_SUBJECT = "local";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CONSENT_DAYS = 180;
const LISTEN_TIMEOUT_MS = 10 * 60 * 1000;
/** How long a `connect --start` stays valid for `connect --finish`. */
export const PENDING_TTL_MS = 10 * 60 * 1000;
const START = "obmcp connect --start";

export type ConnectResult =
  | { connected: true; consent_expires_at: string | null }
  | { connected: false; code: string; message: string; fix: string };

export type ConnectFailure = Extract<ConnectResult, { connected: false }>;

/** Enable Banking functions used by connect; injectable so tests never hit the network. */
export interface ConnectClient {
  findAspsps(country: string, query?: string): Promise<EnableBankingAspsp[]>;
  startAuthorization(input: {
    aspsp: { country: string; name: string };
    redirectUrl: string;
    state: string;
    validUntil?: string;
  }): Promise<EnableBankingAuthorizationResponse>;
  createSession(code: string): Promise<EnableBankingSession>;
  deleteSession(sessionId: string): Promise<void>;
}

export interface ConnectOptions {
  mode: "listen" | "paste";
  open: (url: string) => Promise<void>;
  readLine: () => Promise<string>;
  store: Store;
  config: Config;
  client?: ConnectClient;
  now?: () => Date;
  /** Human-facing output (prompts, auth URL). The CLI wires this to stderr. */
  log?: (message: string) => void;
  /** Listen-mode wait before giving up. Default 10 minutes. */
  timeoutMs?: number;
  /** State generator, for tests. */
  createState?: () => string;
}

const realClient: ConnectClient = {
  findAspsps,
  startAuthorization,
  createSession: (code) => createSession(code),
  deleteSession,
};

export function failure(code: string, message: string, fix: string): ConnectFailure {
  return { connected: false, code, message, fix };
}

function isFailure(value: object): value is ConnectFailure {
  return "connected" in value && value.connected === false;
}

/** `listen` only for plain-http loopback redirect URLs; everything else pastes. */
export function chooseMode(redirectUrl: string, forcePaste: boolean): "listen" | "paste" {
  if (forcePaste) return "paste";
  return redirectUrl.startsWith("http://127.0.0.1:") || redirectUrl.startsWith("http://localhost:")
    ? "listen"
    : "paste";
}

export function configErrorResult(error: ConfigError): ConnectFailure {
  return failure(
    error.code,
    error.code === "not_configured"
      ? `Enable Banking is not configured (missing: ${error.missing.join(", ")}).`
      : "config.json is not valid JSON.",
    error.fix,
  );
}

export function storeErrorResult(error: unknown): ConnectFailure {
  if (error instanceof StoreError) {
    return failure(
      error.code,
      error.message,
      error.code === "key_missing"
        ? "Restore the key file or run `obmcp doctor`."
        : "Restore the original key and store.json from backup, or run `obmcp doctor`.",
    );
  }
  return failure("store_failed", "The local store could not be written.", "Check permissions on the obmcp config directory.");
}

interface Prepared {
  aspsp: EnableBankingAspsp;
  validUntil: string;
}

/** Resolves the bank and the consent end date. */
async function prepare(
  client: ConnectClient,
  config: Config,
  now: () => Date,
): Promise<Prepared | ConnectFailure> {
  let aspsp: EnableBankingAspsp | undefined;
  try {
    const matches = await client.findAspsps(config.country, config.bankName);
    const wanted = config.bankName.trim().toLowerCase();
    aspsp = matches.find((a) => a.name.toLowerCase() === wanted) ?? matches[0];
  } catch (error) {
    return sessionFailure(error);
  }
  if (!aspsp) {
    return failure(
      "bank_not_found",
      `No bank matching "${config.bankName}" in ${config.country} was found in Enable Banking.`,
      "Set bankName and country in config.json (or OBMCP_BANK / OBMCP_COUNTRY) to a supported bank.",
    );
  }
  const maxDays = aspsp.maximum_consent_validity
    ? Math.min(MAX_CONSENT_DAYS, aspsp.maximum_consent_validity / 86400)
    : MAX_CONSENT_DAYS;
  const validUntil = new Date(now().getTime() + maxDays * DAY_MS).toISOString();
  return { aspsp, validUntil };
}

async function authorize(
  client: ConnectClient,
  config: Config,
  prepared: Prepared,
  state: string,
): Promise<EnableBankingAuthorizationResponse | ConnectFailure> {
  try {
    return await client.startAuthorization({
      aspsp: { country: prepared.aspsp.country, name: prepared.aspsp.name },
      redirectUrl: config.redirectUrl,
      state,
      validUntil: prepared.validUntil,
    });
  } catch (error) {
    return sessionFailure(error);
  }
}

export async function runConnect(opts: ConnectOptions): Promise<ConnectResult> {
  const client = opts.client ?? realClient;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => undefined);
  const { config, store } = opts;

  // 1. Resolve the bank.
  const prepared = await prepare(client, config, now);
  if ("connected" in prepared) return prepared;

  // 2. Start authorization.
  const state = (opts.createState ?? randomUUID)();

  let received: ReceivedCallback;
  let closeListener: (() => void) | undefined;
  let listening: Promise<ReceivedCallback | ConnectFailure> | undefined;
  if (opts.mode === "listen") {
    const started = await startListener(config.redirectUrl, opts.timeoutMs ?? LISTEN_TIMEOUT_MS);
    if ("connected" in started) return started;
    listening = started.result;
    closeListener = started.close;
  }

  try {
    const auth = await authorize(client, config, prepared, state);
    if (isFailure(auth)) return auth;

    log(`Open this URL to authorize access at your bank:\n${auth.url}`);
    try {
      await opts.open(auth.url);
    } catch {
      log("Could not open a browser automatically; open the URL above manually.");
    }

    // 3. Obtain the redirect parameters.
    if (listening) {
      log(`Waiting for the bank to redirect to ${config.redirectUrl} ...`);
      const outcome = await listening;
      if ("connected" in outcome) return outcome;
      received = outcome;
    } else {
      log(
        "After approving, your browser will fail to load the redirect page. " +
          "Copy the full URL from the address bar and paste it here:",
      );
      received = parseRedirect(await opts.readLine());
    }
  } finally {
    closeListener?.();
  }

  const checked = checkReceived(received, state, "obmcp connect");
  if ("connected" in checked) return checked;

  // 4. Exchange the code and persist.
  return completeConnection(checked.code, { client, config, store, log });
}

/** Validates the redirect parameters; `retry` is the command that starts over. */
function checkReceived(
  received: ReceivedCallback,
  state: string,
  retry: string,
): { code: string } | ConnectFailure {
  if (!received.code) {
    return failure(
      "missing_code",
      received.error
        ? `The bank redirect carried an error: ${received.error}.`
        : "The pasted/redirected value has no authorization code.",
      retry === START
        ? "Run `obmcp connect --finish '<URL>'` again with the full URL from the browser address bar after approving, or start over with `obmcp connect --start`."
        : "Run `obmcp connect` again and paste the full URL from the browser address bar after approving.",
    );
  }
  if (received.state !== state) {
    return failure(
      "state_mismatch",
      "The redirect state did not match this connect attempt.",
      retry === START
        ? "Run `obmcp connect --start` and use only the URL from that attempt."
        : "Run `obmcp connect` again and use only the URL from the most recent attempt.",
    );
  }
  return { code: received.code };
}

/** Exchanges the code for a session, saves it, and revokes any previous session. */
async function completeConnection(
  code: string,
  ctx: { client: ConnectClient; config: Config; store: Store; log: (message: string) => void },
): Promise<ConnectResult> {
  const { client, config, store, log } = ctx;
  let session: EnableBankingSession;
  try {
    session = await client.createSession(code);
  } catch (error) {
    return sessionFailure(error);
  }
  const sessionId = session.session_id;
  if (!sessionId) {
    return failure(
      "session_failed",
      "Enable Banking returned a session without a session id.",
      "Run `obmcp connect` again.",
    );
  }

  let previous: Awaited<ReturnType<Store["getConnection"]>>;
  try {
    previous = await store.getConnection(LOCAL_SUBJECT);
    const consentExpiresAt = sessionConsentExpiry(session);
    await store.saveConnection({
      consentExpiresAt,
      country: config.country,
      provider: config.bankName,
      sessionId,
      subject: LOCAL_SUBJECT,
    });
    if (previous && previous.sessionId !== sessionId) {
      try {
        await client.deleteSession(previous.sessionId);
      } catch {
        log("Note: the previous bank session could not be revoked; it will expire on its own.");
      }
    }
    return { connected: true, consent_expires_at: consentExpiresAt };
  } catch (error) {
    try {
      await client.deleteSession(sessionId);
    } catch {
      log("Note: the new bank session could not be revoked after a store failure.");
    }
    return storeErrorResult(error);
  }
}

// ---- Two-step agent flow: `connect --start`, then `connect --finish <url>` ----

export interface PendingConnect {
  state: string;
  /** Consent end date requested from the bank. */
  validUntil: string;
  createdAt: string;
}

export type StartResult = { auth_url: string; expires_at: string } | ConnectFailure;

/**
 * Starts authorization and persists the state to `pending-connect.json`
 * (0600, dir 0700). Prints only the auth URL and when the attempt expires.
 */
export async function runConnectStart(opts: {
  config: Config;
  dir: string;
  client?: ConnectClient;
  now?: () => Date;
  createState?: () => string;
}): Promise<StartResult> {
  const client = opts.client ?? realClient;
  const now = opts.now ?? (() => new Date());
  const prepared = await prepare(client, opts.config, now);
  if ("connected" in prepared) return prepared;
  const state = (opts.createState ?? randomUUID)();
  const auth = await authorize(client, opts.config, prepared, state);
  if (isFailure(auth)) return auth;
  const createdAt = now();
  const pending: PendingConnect = {
    state,
    validUntil: prepared.validUntil,
    createdAt: createdAt.toISOString(),
  };
  try {
    await ensurePrivateDir(opts.dir);
    await writeAtomic(pendingConnectPath(opts.dir), `${JSON.stringify(pending)}\n`);
  } catch {
    return failure(
      "store_failed",
      `Could not write ${pendingConnectPath(opts.dir)}.`,
      `Check permissions on ${opts.dir}, then run \`${START}\` again.`,
    );
  }
  return {
    auth_url: auth.url,
    expires_at: new Date(createdAt.getTime() + PENDING_TTL_MS).toISOString(),
  };
}

async function readPending(dir: string): Promise<PendingConnect | null> {
  let raw: string;
  try {
    raw = await readFile(pendingConnectPath(dir), "utf8");
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(raw) as Partial<PendingConnect>;
    if (
      typeof value.state === "string" &&
      typeof value.validUntil === "string" &&
      typeof value.createdAt === "string" &&
      Number.isFinite(Date.parse(value.createdAt))
    )
      return value as PendingConnect;
  } catch {
    // Unparseable: treat as no pending attempt.
  }
  return null;
}

/** Completes a `connect --start` attempt from the URL the browser was redirected to. */
export async function runConnectFinish(opts: {
  redirectedUrl: string;
  config: Config;
  dir: string;
  openStore: () => Promise<Store>;
  client?: ConnectClient;
  now?: () => Date;
  log?: (message: string) => void;
}): Promise<ConnectResult> {
  const client = opts.client ?? realClient;
  const now = opts.now ?? (() => new Date());
  const pending = await readPending(opts.dir);
  if (!pending)
    return failure(
      "no_pending_connect",
      "There is no connect attempt to finish.",
      START,
    );
  if (now().getTime() - Date.parse(pending.createdAt) > PENDING_TTL_MS)
    return failure(
      "pending_expired",
      "The connect attempt is more than 10 minutes old.",
      START,
    );

  const checked = checkReceived(parseRedirect(opts.redirectedUrl), pending.state, START);
  if ("connected" in checked) {
    if (checked.code === "state_mismatch") await rm(pendingConnectPath(opts.dir), { force: true });
    return checked;
  }

  let store: Store;
  try {
    store = await opts.openStore();
  } catch (error) {
    return storeErrorResult(error);
  }
  const result = await completeConnection(checked.code, {
    client,
    config: opts.config,
    store,
    log: opts.log ?? (() => undefined),
  });
  if (result.connected) await rm(pendingConnectPath(opts.dir), { force: true });
  return result;
}

interface ReceivedCallback {
  code: string | null;
  state: string | null;
  error: string | null;
}

/** Accepts a full redirected URL or a bare query string. */
export function parseRedirect(input: string): ReceivedCallback {
  let query = input.trim();
  const hash = query.indexOf("#");
  if (hash >= 0) query = query.slice(0, hash);
  const q = query.indexOf("?");
  if (q >= 0) query = query.slice(q + 1);
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(query)) query = "";
  const params = new URLSearchParams(query);
  return {
    code: params.get("code") || null,
    state: params.get("state"),
    error: params.get("error"),
  };
}

function sessionFailure(error: unknown): ConnectFailure {
  const message =
    error instanceof EnableBankingError ? error.message : "Enable Banking request failed.";
  return failure(
    "session_failed",
    message,
    "Check applicationId, the private key, and that the redirect URL is registered in your Enable Banking app, then run `obmcp doctor`.",
  );
}

async function startListener(
  redirectUrl: string,
  timeoutMs: number,
): Promise<{ result: Promise<ReceivedCallback | ConnectFailure>; close: () => void } | ConnectFailure> {
  const url = new URL(redirectUrl);
  const port = Number(url.port);
  // Bind what the browser will connect to: `localhost` lets Node resolve it.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const path = url.pathname;
  let settle!: (value: ReceivedCallback | ConnectFailure) => void;
  const result = new Promise<ReceivedCallback | ConnectFailure>((resolve) => {
    settle = resolve;
  });
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", url.origin);
    if (reqUrl.pathname !== path) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("obmcp: you can close this tab and return to the terminal.");
    settle({
      code: reqUrl.searchParams.get("code") || null,
      state: reqUrl.searchParams.get("state"),
      error: reqUrl.searchParams.get("error"),
    });
  });
  const timer = setTimeout(
    () =>
      settle(
        failure(
          "timeout",
          "No redirect received within the time limit.",
          "Run `obmcp connect` again and complete the bank approval promptly.",
        ),
      ),
    timeoutMs,
  );
  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve());
    });
  } catch {
    clearTimeout(timer);
    return failure(
      "listen_failed",
      `Could not listen on ${url.host}.`,
      "Free that port or use `obmcp connect --paste`.",
    );
  }
  return { result, close };
}

// ---- CLI layer ----

export interface ConnectCliDeps {
  env?: NodeJS.ProcessEnv;
  open: (url: string) => Promise<void>;
  readLine: () => Promise<string>;
  /** Whether stdin is an interactive terminal. Default: `process.stdin.isTTY`. */
  isTTY?: boolean;
  /** stdout writer (final summary or JSON). */
  out: (text: string) => void;
  /** stderr writer (prompts, URL). */
  err: (text: string) => void;
  openStore?: (dir: string) => Promise<Store>;
  loadConfig?: typeof loadConfig;
  client?: ConnectClient;
  now?: () => Date;
  timeoutMs?: number;
  createState?: () => string;
}

/** Returns the process exit code. */
export async function connectCommand(argv: string[], deps: ConnectCliDeps): Promise<number> {
  const json = argv.includes("--json");
  const paste = argv.includes("--paste");
  const start = argv.includes("--start");
  const finishAt = argv.indexOf("--finish");
  const fail = (result: ConnectFailure): number => {
    if (json) deps.out(`${JSON.stringify(result)}\n`);
    else deps.out(`Connect failed (${result.code}): ${result.message}\nFix: ${result.fix}\n`);
    return 1;
  };
  const finish = (result: ConnectResult): number => {
    if (!result.connected) return fail(result);
    if (json) deps.out(`${JSON.stringify(result)}\n`);
    else deps.out(`Connected. Consent expires: ${result.consent_expires_at ?? "unknown"}\n`);
    return 0;
  };

  const env = deps.env ?? process.env;
  const dir = configDir(env);
  const openStore = () =>
    (deps.openStore ?? ((d) => FileStore.open(d, { createKey: true })))(dir);

  if (start && finishAt >= 0)
    return fail(
      failure("invalid_arguments", "--start and --finish cannot be combined.", START),
    );
  const redirectedUrl = finishAt >= 0 ? argv[finishAt + 1] : undefined;
  if (finishAt >= 0 && (!redirectedUrl || redirectedUrl.startsWith("--")))
    return fail(
      failure(
        "invalid_arguments",
        "--finish needs the URL the browser was redirected to.",
        "Run `obmcp connect --finish '<full URL from the address bar>'` (single-quoted).",
      ),
    );

  const config = (deps.loadConfig ?? loadConfig)(env);
  if (isConfigError(config)) return fail(configErrorResult(config));

  if (start) {
    const result = await runConnectStart({
      config,
      dir,
      client: deps.client,
      now: deps.now,
      createState: deps.createState,
    });
    if ("connected" in result) return fail(result);
    if (json) deps.out(`${JSON.stringify(result)}\n`);
    else
      deps.out(
        `Open this URL and approve access at your bank:\n${result.auth_url}\n` +
          `Then run: obmcp connect --finish '<URL from the address bar>' (before ${result.expires_at})\n`,
      );
    return 0;
  }

  if (redirectedUrl !== undefined)
    return finish(
      await runConnectFinish({
        redirectedUrl,
        config,
        dir,
        openStore,
        client: deps.client,
        now: deps.now,
        log: (m) => deps.err(`${m}\n`),
      }),
    );

  const mode = chooseMode(config.redirectUrl, paste);
  if (mode === "paste" && !(deps.isTTY ?? process.stdin.isTTY === true))
    return fail(
      failure(
        "needs_terminal",
        "Paste mode needs an interactive terminal; stdin is not a TTY.",
        START,
      ),
    );

  let store: Store;
  try {
    store = await openStore();
  } catch (error) {
    return fail(storeErrorResult(error));
  }

  return finish(
    await runConnect({
      mode,
      open: deps.open,
      readLine: deps.readLine,
      store,
      config,
      client: deps.client,
      now: deps.now,
      timeoutMs: deps.timeoutMs,
      createState: deps.createState,
      log: (m) => deps.err(`${m}\n`),
    }),
  );
}
