import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PassThrough, Writable } from "node:stream";
import { after, test } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { startStdioServer, type StdioServerDeps } from "./mcp.js";
import type { Config, ConfigError } from "../lib/config.js";
import type { BankApi } from "../lib/banking/reader.js";
import { EnableBankingError } from "../lib/enable-banking/client.js";
import type { EnableBankingTransaction } from "../lib/enable-banking/types.js";
import { CHATGPT_TOOLS } from "../lib/mcp/tools.js";
import packageJson from "../../package.json" with { type: "json" };
import { MemoryStore } from "../lib/store/memory.js";
import type { FinancialRule } from "../lib/analysis/classification.js";

const SUBJECT = "local";
const range = { date_from: "2026-01-01", date_to: "2026-02-01" };
const CONFIG: Config = {
  applicationId: "synthetic-app",
  privateKeyPem: "synthetic-pem",
  country: "IE",
  bankName: "Synthetic",
  redirectUrl: "https://localhost/obmcp-callback",
};
const NOT_CONFIGURED: ConfigError = {
  code: "not_configured",
  missing: ["applicationId", "privateKey"],
  fix: "Set applicationId and privateKeyPath in config.json.",
};
const EXAMPLE_RULES: FinancialRule[] = [
  { id: "example-apple-business", priority: 100, merchant_key: "apple", direction: "debit", except_amount: { currency: "EUR", amount: "4.99" }, purpose: "business", project: "ACME", zero_amount: false, flow_kind: "expense" },
  { id: "example-apple-distribution", priority: 100, merchant_key: "apple_distribution", direction: "credit", except_amount: null, purpose: "business", project: "ACME", flow_kind: "revenue" },
  { id: "example-hosting", priority: 100, merchant_key: "hetzner", direction: "debit", except_amount: null, purpose: "business", project: "ACME", flow_kind: "expense" },
];

const roots: string[] = [];
after(async () => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

/** Client transport over the server's stdin/stdout streams. */
class StreamClientTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  readonly #buffer = new ReadBuffer();
  constructor(private readonly stdin: PassThrough) {}
  async start() {}
  async send(message: JSONRPCMessage) {
    this.stdin.write(serializeMessage(message));
  }
  async close() {
    this.onclose?.();
  }
  receive(chunk: Buffer) {
    this.#buffer.append(chunk);
    for (let message = this.#buffer.readMessage(); message; message = this.#buffer.readMessage())
      this.onmessage?.(message);
  }
}

async function start(deps: StdioServerDeps) {
  const stdin = new PassThrough();
  const transport = new StreamClientTransport(stdin);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdout = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      stdoutChunks.push(chunk.toString());
      transport.receive(chunk);
      callback();
    },
  });
  const stderr = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      stderrChunks.push(chunk.toString());
      callback();
    },
  });
  const done = startStdioServer({ stdin, stdout, stderr }, deps);
  const client = new Client({ name: "stdio-test", version: "0.0.0" });
  await client.connect(transport);
  return {
    client,
    stdoutChunks,
    stderrChunks,
    async close() {
      await client.close();
      stdin.end();
      await done;
    },
  };
}

function syntheticBank() {
  const calls: Array<{ accountId: string; query: unknown }> = [];
  const rows: EnableBankingTransaction[] = Array.from({ length: 60 }, (_, i) => ({
    booking_date: "2026-01-15",
    creditor: { name: "Coffee kiosk" },
    credit_debit_indicator: "DBIT",
    entry_reference: `private-entry-${i}`,
    status: i === 59 ? "PDNG" : "BOOK",
    transaction_amount: { amount: "0.10", currency: "EUR" },
  }));
  const bank: BankApi = {
    getSession: async () => ({
      accounts: [{ uid: "private-account-one", iban: "private-iban" }, { uid: "private-account-two" }],
    }),
    getAccountDetails: async () => ({ cash_account_type: "CARD", currency: "EUR" }),
    getAccountBalances: async () => [{ balance_amount: { amount: "10.00", currency: "EUR" } }],
    getAllAccountTransactions: async (accountId, query) => {
      calls.push({ accountId, query });
      return rows;
    },
  };
  return { bank, calls };
}

async function connectedStore() {
  const store = new MemoryStore();
  await store.saveConnection({ subject: SUBJECT, sessionId: "server-session-local", country: "IE", provider: "Synthetic" });
  return store;
}

/** Runs one stdio server with a connected store; returns call helpers. */
async function harness(bank: BankApi, store?: MemoryStore) {
  const s = store ?? (await connectedStore());
  // Delegate at call time so tests can swap bank methods mid-test.
  const live = Object.fromEntries(
    (["getSession", "getAccountDetails", "getAccountBalances", "getAllAccountTransactions"] as const).map(
      (key) => [key, (...args: unknown[]) => (bank[key] as (...a: unknown[]) => unknown)(...args)],
    ),
  ) as unknown as BankApi;
  const server = await start({ loadConfig: () => CONFIG, openStore: async () => s, bank: live });
  after(() => server.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await server.client.callTool({ name, arguments: args });
    return { result, content: (result.structuredContent ?? {}) as Record<string, unknown> };
  };
  return { ...server, store: s, call };
}

const errorCode = (content: Record<string, unknown>) => z.object({ code: z.string() }).parse(content.error).code;
const refs = (value: unknown) => z.array(z.object({ transaction_ref: z.string() })).parse(value);

// ---- Brief cases ----

test("initialize handshake and tools/list over stdio publish the full tool set", async () => {
  const server = await start({ loadConfig: () => CONFIG, openStore: async () => new MemoryStore(), bank: syntheticBank().bank });
  try {
    assert.deepEqual(server.client.getServerVersion(), { name: "open-banking-mcp", version: packageJson.version });
    assert.match(server.client.getInstructions() ?? "", /obmcp connect/);
    const { tools } = await server.client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), CHATGPT_TOOLS.map((tool) => tool.name));
  } finally {
    await server.close();
  }
});

test("with no config and no store the server starts and reports how to connect", async () => {
  const root = await mkdtemp(join(tmpdir(), "obmcp-mcp-"));
  roots.push(root);
  const env = { OBMCP_HOME: join(root, "config"), HOME: root };
  const server = await start({ env, loadConfig: () => NOT_CONFIGURED });
  try {
    assert.equal((await server.client.listTools()).tools.length, CHATGPT_TOOLS.length);
    const status = await server.client.callTool({ name: "get_connection_status", arguments: {} });
    assert.equal(status.isError, undefined);
    const content = status.structuredContent as Record<string, unknown>;
    assert.equal(content.connected, false);
    assert.equal(content.fix, "obmcp connect");
    assert.match(String(content.message), /not configured/);
    const summary = await server.client.callTool({ name: "summarize_spending", arguments: {} });
    assert.equal(summary.isError, true);
    assert.deepEqual((summary.structuredContent as { error: unknown }).error, {
      code: "not_configured",
      message: "Enable Banking is not configured (missing: applicationId, privateKey).",
      fix: NOT_CONFIGURED.fix,
    });
    const rules = await server.client.callTool({ name: "list_classification_rules", arguments: {} });
    assert.deepEqual(rules.structuredContent, { rules: [], overrides: [] });
  } finally {
    await server.close();
  }
});

test("a store whose key file is missing returns key_missing with a non-destructive fix", async () => {
  const root = await mkdtemp(join(tmpdir(), "obmcp-mcp-"));
  roots.push(root);
  const dir = join(root, "config");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "store.json"), JSON.stringify({ version: 1, subjects: [] }));
  const server = await start({ env: { OBMCP_HOME: dir }, loadConfig: () => CONFIG });
  try {
    assert.equal((await server.client.listTools()).tools.length, CHATGPT_TOOLS.length);
    for (const name of ["get_connection_status", "list_classification_rules", "find_transactions"]) {
      const result = await server.client.callTool({ name, arguments: {} });
      assert.equal(result.isError, true);
      const error = (result.structuredContent as { error: { code: string; fix: string } }).error;
      assert.equal(error.code, "key_missing");
      assert.match(error.fix, /restore the key file/i);
      assert.match(error.fix, /obmcp doctor/);
      assert.doesNotMatch(error.fix, /\b(rm|delete|remove)\b/i);
    }
    assert.match(server.stderrChunks.join(""), /key_missing/);
  } finally {
    await server.close();
  }
});

test("an expired provider session returns consent_expired with the connect fix", async () => {
  const { bank } = syntheticBank();
  bank.getSession = async () => {
    throw new EnableBankingError("private provider detail", 401, { error: "EXPIRED_SESSION" });
  };
  const { call } = await harness(bank);
  const { result, content } = await call("summarize_spending", range);
  assert.equal(result.isError, true);
  assert.deepEqual(content.error, {
    code: "consent_expired",
    message: "Bank consent has expired. Reconnect your bank.",
    fix: "obmcp connect",
  });
});

test("stdout carries only JSON-RPC, even when library code logs during a tool call", async () => {
  const { bank } = syntheticBank();
  const getSession = bank.getSession;
  bank.getSession = async (id) => {
    console.log("library noise on console.log");
    console.info("library noise on console.info");
    console.debug("library noise on console.debug");
    return getSession(id);
  };
  const server = await harness(bank);
  await server.call("get_account_summary", range);
  await server.call("upsert_classification_rule", EXAMPLE_RULES[0]);
  assert.ok(server.stdoutChunks.length > 2);
  for (const chunk of server.stdoutChunks) {
    assert.ok(chunk.endsWith("\n"), "each stdout write is one newline-terminated message");
    for (const line of chunk.trimEnd().split("\n"))
      assert.equal(z.object({ jsonrpc: z.literal("2.0") }).safeParse(JSON.parse(line)).success, true, line);
  }
  const stderr = server.stderrChunks.join("");
  for (const method of ["log", "info", "debug"]) assert.match(stderr, new RegExp(`library noise on console.${method}`));
});

test("upsert_classification_rule succeeds because local scopes include writes", async () => {
  const { call, store } = await harness(syntheticBank().bank);
  const { result, content } = await call("upsert_classification_rule", EXAMPLE_RULES[2]);
  assert.equal(result.isError, undefined);
  assert.deepEqual(content.rule, EXAMPLE_RULES[2]);
  assert.deepEqual(await store.listRules(SUBJECT), [EXAMPLE_RULES[2]]);
  const deleted = await call("delete_classification_rule", { id: EXAMPLE_RULES[2].id });
  assert.deepEqual(deleted.content, { id: EXAMPLE_RULES[2].id, deleted: true });
});

test("`obmcp mcp` as a real process writes only JSON-RPC to stdout and exits 0 when stdin closes", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "obmcp-mcp-"));
  roots.push(root);
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", cli, "mcp"], {
    cwd: repoRoot,
    env: { PATH: process.env.PATH, HOME: root, OBMCP_HOME: join(root, "config") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const responses = async (count: number, deadlineMs = 10_000) => {
    const deadline = Date.now() + deadlineMs;
    while (stdout.split("\n").filter(Boolean).length < count) {
      if (Date.now() > deadline || child.exitCode !== null)
        throw new Error(`expected ${count} stdout messages; exit=${child.exitCode}; stderr:\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "process-test", version: "1" } } });
  await responses(1);
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  send({ id: 3, method: "tools/call", params: { name: "get_connection_status", arguments: {} } });
  await responses(3);
  child.stdin.end();
  assert.equal(await exited, 0);
  const messages = stdout.trimEnd().split("\n").map((line) => JSON.parse(line) as { jsonrpc: string; id: number; result: Record<string, unknown> });
  assert.ok(messages.every((message) => message.jsonrpc === "2.0"));
  assert.equal(z.array(z.unknown()).parse(messages[1].result.tools).length, CHATGPT_TOOLS.length);
  assert.deepEqual(z.object({ connected: z.boolean(), fix: z.string() }).parse(messages[2].result.structuredContent), { connected: false, fix: "obmcp connect" });
  assert.match(stderr, /not_configured/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

// ---- Ported tool-behaviour cases (from the hosted transport tests) ----

test("account selection, exact whole-result totals and paging over stdio", async () => {
  const { bank, calls } = syntheticBank();
  const { call } = await harness(bank);
  const summary = (await call("get_account_summary", range)).content;
  const account_refs = [z.array(z.object({ account_ref: z.string() })).parse(summary.accounts)[0].account_ref];
  calls.length = 0;
  const first = (await call("find_transactions", { ...range, account_refs, limit: 50 })).content;
  assert.equal(first.matched_count, 59);
  assert.equal(first.page_limited_by_size, true);
  assert.deepEqual(first.totals, [{ currency: "EUR", count: 59, debit: "5.90", credit: "0", net: "-5.90" }]);
  assert.deepEqual(calls.map(({ accountId }) => accountId), ["private-account-one"]);
  const found = refs(first.transactions);
  let next = first.next_cursor;
  while (typeof next === "string") {
    const page = (await call("find_transactions", { cursor: next })).content;
    found.push(...refs(page.transactions));
    next = page.next_cursor;
  }
  assert.equal(next, null);
  assert.equal(new Set(found.map((row) => row.transaction_ref)).size, 59);
  const totals = (await call("get_transaction_totals", { ...range, account_refs })).content;
  assert.deepEqual(totals.totals, first.totals);
  assert.equal("transactions" in totals, false);
  for (const output of [summary, first, totals])
    assert.doesNotMatch(JSON.stringify(output), /private-account|private-iban|private-entry|server-session/);
});

test("status filters reach the provider and private provider errors never leak", async () => {
  const { bank, calls } = syntheticBank();
  const { call } = await harness(bank);
  const unknown = await call("get_transaction_totals", { ...range, account_refs: [`acc_${"x".repeat(43)}`] });
  assert.equal(unknown.result.isError, true);
  assert.equal(errorCode(unknown.content), "invalid_request");
  const account_ref = z.array(z.object({ account_ref: z.string() })).parse((await call("get_account_summary", range)).content.accounts)[0].account_ref;
  calls.length = 0;
  const pending = (await call("get_transaction_totals", { ...range, account_refs: [account_ref], status: "PDNG" })).content;
  assert.equal(pending.matched_count, 1);
  assert.deepEqual(calls[0], {
    accountId: "private-account-one",
    query: { dateFrom: "2026-01-01", dateTo: "2026-02-01", windowDays: 31, transactionStatus: "PDNG" },
  });
  for (const status of ["all", "UNKNOWN"]) {
    calls.length = 0;
    await call("get_transaction_totals", { ...range, status });
    assert.ok(calls.length > 0 && calls.every(({ query }) => !JSON.stringify(query).includes("transactionStatus")));
  }
  bank.getSession = async () => {
    throw new Error("private-account-one private-provider-key");
  };
  const failed = await call("find_transactions", range);
  assert.equal(failed.result.isError, true);
  assert.doesNotMatch(JSON.stringify(failed.result), /private-account|private-provider-key/);
});

test("summary and period comparison expose BOOK-only monthly estimates with excluded counts", async () => {
  const { call } = await harness(syntheticBank().bank);
  const summary = (await call("summarize_spending", range)).content;
  assert.match(String(summary.estimate), /Monthly projections/);
  const excluded = z.object({ excluded_non_booked_transactions: z.number() });
  assert.equal(excluded.parse(summary.debug_counts).excluded_non_booked_transactions, 2);
  const compared = (await call("compare_spending_periods", {
    current_from: "2026-01-01", current_to: "2026-02-01", previous_from: "2026-01-01", previous_to: "2026-02-01",
  })).content;
  assert.equal(compared.discretionary_monthly_change, 0);
  const current = z.object({ analysis: z.object({ debug_counts: excluded }) }).parse(compared.current);
  assert.equal(current.analysis.debug_counts.excluded_non_booked_transactions, 2);
});

test("status persists provider consent expiry without fetching transactions", async () => {
  const { bank, calls } = syntheticBank();
  const store = await connectedStore();
  const { call } = await harness(bank, store);
  const expires = new Date(Date.now() + 5 * 86400000).toISOString();
  bank.getSession = async () => ({ accounts: ["private-account-one"], access: { valid_until: expires } });
  const status = (await call("get_connection_status")).content;
  assert.equal(status.consent_expires_at, expires);
  assert.equal(z.object({ state: z.string() }).parse(status.consent).state, "expiring");
  assert.equal((await store.getConnection(SUBJECT))?.consentExpiresAt, expires);
  assert.equal(status.fix, "obmcp connect");
  assert.equal(calls.length, 0);
  bank.getSession = async () => ({ accounts: [], access: { valid_until: "invalid" } });
  assert.equal((await call("get_connection_status")).content.consent_expires_at, null);
  assert.equal((await store.getConnection(SUBJECT))?.consentExpiresAt, null);
});

test("expired consent blocks every bank-data tool with a safe structured error", async () => {
  const { bank, calls } = syntheticBank();
  bank.getSession = async () => ({ accounts: ["private-account-one"], access: { valid_until: "2020-01-01T00:00:00Z" } });
  const { call } = await harness(bank);
  for (const name of ["get_account_summary", "find_transactions", "get_transaction_totals", "summarize_spending", "compare_spending_periods", "get_recurring_transactions"]) {
    const { result, content } = await call(name, range);
    assert.equal(result.isError, true);
    assert.deepEqual(content.error, { code: "consent_expired", message: "Bank consent has expired. Reconnect your bank.", fix: "obmcp connect" });
  }
  assert.equal(calls.length, 0);
});

test("early provider expiry is recognized at session and transaction stages without conflating other 401s", async () => {
  for (const stage of ["session", "transactions"] as const)
    for (const providerCode of ["EXPIRED_SESSION", "INVALID_SIGNATURE"]) {
      const { bank } = syntheticBank();
      const fail = async (): Promise<never> => {
        throw new EnableBankingError("private-iban private-account private-provider-key", 401, { error: providerCode, message: "private-session" });
      };
      if (stage === "session") bank.getSession = fail;
      else bank.getAllAccountTransactions = fail;
      const server = await harness(bank);
      const { result, content } = await server.call("get_transaction_totals", range);
      assert.equal(result.isError, true);
      assert.equal(errorCode(content), providerCode === "EXPIRED_SESSION" ? "consent_expired" : "bank_unavailable");
      assert.doesNotMatch(JSON.stringify(result), /private-|INVALID_SIGNATURE|EXPIRED_SESSION/);
      await server.close();
    }
});

test("fetch outcomes persist per account and resource, keeping prior success after a failure", async () => {
  const { bank } = syntheticBank();
  const store = await connectedStore();
  const { call } = await harness(bank, store);
  await call("get_account_summary", range);
  const schema = z.array(z.object({
    account_ref: z.string(), resource: z.string(), last_result: z.string(),
    last_success: z.object({ completed_at: z.string(), returned_count: z.number(), latest_booked_transaction_date: z.string().nullable() }).nullable(),
  }));
  const old = schema.parse((await call("get_connection_status")).content.data_status);
  assert.equal(old.length, 4);
  bank.getAllAccountTransactions = async (accountId) => {
    if (accountId === "private-account-one") throw new Error("private provider failed on later page");
    return [];
  };
  const failed = await call("get_transaction_totals", range);
  assert.equal(failed.result.isError, true);
  assert.equal("totals" in failed.content, false);
  const afterRows = schema.parse(failed.content.data_status);
  const failedTx = afterRows.find((row) => row.resource === "transactions" && row.last_result === "failed")!;
  const emptyTx = afterRows.find((row) => row.resource === "transactions" && row.last_result === "success")!;
  assert.deepEqual(failedTx.last_success, old.find((row) => row.account_ref === failedTx.account_ref && row.resource === "transactions")!.last_success);
  assert.equal(emptyTx.last_success!.returned_count, 0);
  assert.equal(emptyTx.last_success!.latest_booked_transaction_date, null);
  bank.getAllAccountTransactions = async () => {
    throw new Error("Status must not fetch transactions");
  };
  const persisted = (await call("get_connection_status")).content.data_status;
  assert.deepEqual(persisted, await store.getAccountFetchObservations((await store.getConnection(SUBJECT))!));
  assert.deepEqual(schema.parse(persisted).filter((row) => row.resource === "balances"), old.filter((row) => row.resource === "balances"));
});

test("invalid bank dates and amounts fail as invalid_bank_data without recording success", async () => {
  for (const bad of [
    { booking_date: "2026-02-30", amount: "1" },
    { booking_date: "2026-01-01", amount: "1e9" },
    { booking_date: null, value_date: null, transaction_date: null, amount: "1" },
    { booking_date: "2026-01-01", value_date: "not-a-date", amount: "1" },
  ]) {
    const { bank } = syntheticBank();
    bank.getAllAccountTransactions = async () => [{
      status: "BOOK", booking_date: bad.booking_date, value_date: bad.value_date, transaction_date: bad.transaction_date,
      credit_debit_indicator: "DBIT", transaction_amount: { amount: bad.amount, currency: "EUR" },
    }];
    const server = await harness(bank);
    const { result, content } = await server.call("find_transactions", range);
    assert.equal(result.isError, true);
    assert.equal(errorCode(content), "invalid_bank_data");
    assert.ok(z.array(z.object({ last_result: z.string(), last_success: z.null() })).parse(content.data_status).every((row) => row.last_result === "failed"));
    await server.close();
  }
});

test("balances keep exact large decimals and as-of values; malformed balance dates fail", async () => {
  const { bank } = syntheticBank();
  bank.getAccountBalances = async () => [{
    balance_amount: { amount: "9007199254740993.12345", currency: "EUR" },
    reference_date: "2026-01-31", last_change_date_time: "2026-01-31T12:00:00Z", balance_type: "CLBD",
  }];
  const { call } = await harness(bank);
  const accounts = z.array(z.object({ balances: z.array(z.record(z.string(), z.unknown())) })).parse((await call("get_account_summary", range)).content.accounts);
  assert.deepEqual(accounts[0].balances[0], {
    amount_decimal: "9007199254740993.12345", currency: "EUR", type: "CLBD",
    reference_date: "2026-01-31", last_change_date_time: "2026-01-31T12:00:00Z",
  });
  bank.getAccountBalances = async () => [{ balance_amount: { amount: "10.00", currency: "EUR" }, reference_date: "2026-02-30", last_change_date_time: null }];
  const failed = await call("get_account_summary", range);
  assert.equal(failed.result.isError, true);
  assert.equal(errorCode(failed.content), "invalid_bank_data");
});

test("one fixture yields the same project totals across search, totals, summary and comparison", async () => {
  const { bank } = syntheticBank();
  bank.getSession = async () => ({ accounts: ["private-account-one"] });
  const examples: Array<[string, string, "CRDT" | "DBIT", string]> = [
    ["Apple.com/bill", "19.99", "DBIT", "CARD_PAYMENT"],
    ["Apple.com/bill", "9.990", "DBIT", "CARD_PAYMENT"],
    ["Apple.com/bill", "4.99", "DBIT", "CARD_PAYMENT"],
    ["Hetzner", "10.20", "DBIT", "CARD_PAYMENT"],
    ["Hetzner", "0.00", "DBIT", "CARD_PAYMENT"],
    ["Apple Distribution International", "100.00", "CRDT", "TOPUP"],
    ["Apple Distribution", "25.25", "CRDT", "TOPUP"],
    ["Amazon*marketplace", "50", "DBIT", "CARD_PAYMENT"],
    ["From Instant Access Savings", "500", "CRDT", "TRANSFER"],
  ];
  bank.getAllAccountTransactions = async () => examples.map(([merchant, amount, direction, code], index) => ({
    booking_date: "2026-01-15", status: "BOOK", creditor: { name: merchant }, debtor: { name: merchant },
    credit_debit_indicator: direction, bank_transaction_code: { code, sub_code: null },
    entry_reference: `private-reference-${index}`, transaction_amount: { amount, currency: "EUR" },
  }));
  const store = await connectedStore();
  for (const rule of EXAMPLE_RULES) await store.upsertRule(SUBJECT, rule);
  const { call } = await harness(bank, store);
  const filters = { purpose: "business", project: "ACME", currency: "EUR" };
  const found = (await call("find_transactions", { ...range, ...filters })).content;
  assert.equal(found.matched_count, 6);
  assert.deepEqual(found.totals, [{ currency: "EUR", count: 6, debit: "40.180", credit: "125.25", net: "85.070" }]);
  assert.deepEqual(found.classified_totals, [{ currency: "EUR", expense: "40.180", income: "0", revenue: "125.25", refund: "0", transfer: "0", unknown: "0" }]);
  const totals = (await call("get_transaction_totals", { ...range, ...filters })).content;
  const summary = (await call("summarize_spending", { ...range, ...filters })).content;
  const comparison = (await call("compare_spending_periods", {
    ...filters, current_from: range.date_from, current_to: range.date_to, previous_from: range.date_from, previous_to: range.date_to,
  })).content;
  const record = z.record(z.string(), z.unknown());
  for (const result of [totals, summary, record.parse(comparison.current), record.parse(comparison.previous)]) {
    assert.deepEqual(result.totals, found.totals);
    assert.deepEqual(result.classified_totals, found.classified_totals);
  }
  const full = (await call("find_transactions", { ...range, ...filters, detail: "full" })).content;
  const fullRows = z.array(z.object({ transaction_ref: z.string(), zero_amount: z.boolean(), purpose: z.string(), project: z.string(), flow_kind: z.string() })).parse(full.transactions);
  assert.deepEqual(fullRows.map((row) => row.transaction_ref), refs(found.transactions).map((row) => row.transaction_ref));
  const zero = fullRows.filter((row) => row.zero_amount);
  assert.deepEqual(zero.map(({ purpose, project, flow_kind }) => [purpose, project, flow_kind]), [["business", "ACME", "expense"]]);
  const byRaw = (await call("find_transactions", { ...range, merchant: "Apple Distribution International", detail: "full" })).content;
  assert.equal(byRaw.matched_count, 1);
  const raw = z.array(z.record(z.string(), z.unknown())).parse(byRaw.transactions)[0];
  assert.equal(raw.merchant, "Apple Distribution");
  assert.equal(raw.raw_descriptor, "Apple Distribution International");
  assert.deepEqual((await call("list_classification_rules")).content.rules, [...EXAMPLE_RULES].sort((a, b) => a.id.localeCompare(b.id)));
});

test("transaction references survive rule changes while old paging cursors are rejected", async () => {
  const { call, store } = await harness(syntheticBank().bank);
  const first = (await call("find_transactions", { ...range, limit: 1 })).content;
  const before = refs(first.transactions)[0].transaction_ref;
  await store.upsertRule(SUBJECT, { id: "coffee", priority: 1, merchant_text: "Coffee kiosk", direction: "debit", except_amount: null, purpose: "business", project: null, flow_kind: null });
  const expired = await call("find_transactions", { cursor: first.next_cursor });
  assert.equal(expired.result.isError, true);
  assert.equal(errorCode(expired.content), "invalid_request");
  assert.equal(refs((await call("find_transactions", { ...range, limit: 1 })).content.transactions)[0].transaction_ref, before);
});

test("recurring results honor project filters, evidence coverage and bounded paging", async () => {
  const { bank } = syntheticBank();
  bank.getSession = async () => ({ accounts: ["private-account-one"] });
  bank.getAllAccountTransactions = async () =>
    ["2026-08-01", "2026-09-01", "2026-10-01"].flatMap((date, index) =>
      ["Hetzner", "Amazon Prime"].map((merchant) => ({
        status: "BOOK", booking_date: date, credit_debit_indicator: "DBIT", creditor: { name: merchant },
        transaction_amount: { amount: index === 2 ? "10.99" : "9.99", currency: "EUR" },
      })),
    );
  const store = await connectedStore();
  for (const rule of EXAMPLE_RULES) await store.upsertRule(SUBJECT, rule);
  const { call } = await harness(bank, store);
  const today = new Date().toISOString().slice(0, 10);
  const request = { date_from: "2026-08-01", date_to: today, purpose: "business", project: "ACME", currency: "EUR" };
  const recurring = z.array(z.record(z.string(), z.unknown())).parse((await call("get_recurring_transactions", request)).content.recurring);
  assert.equal(recurring.length, 1);
  assert.equal(recurring[0].merchant, "Hetzner");
  assert.equal(recurring[0].cadence, "monthly");
  assert.equal(recurring[0].charge_state, "overdue_not_observed");
  assert.equal(recurring[0].provider_history_complete, "unknown");
  const historical = (await call("get_recurring_transactions", { ...request, date_to: "2026-10-31" })).content;
  assert.equal(z.array(z.object({ overdue_not_observed: z.null() })).parse(historical.recurring).length, 1);
  const paged = (await call("get_recurring_transactions", { date_from: "2026-08-01", date_to: today, limit: 1 })).content;
  assert.equal(z.array(z.unknown()).parse(paged.recurring).length, 1);
  assert.equal(paged.matched_count, 2);
  assert.equal(paged.next_offset, 1);
});

for (const [stage, tool] of [
  ["transaction fetch", "get_transaction_totals"],
  ["session status", "get_connection_status"],
  ["account details", "get_account_summary"],
  ["observation lookup", "get_connection_status"],
  ["observation lookup", "find_transactions"],
] as const)
  test(`${tool} rejects a connection replaced during ${stage}`, async () => {
    const { bank } = syntheticBank();
    const store = await connectedStore();
    let replaced = false;
    const replace = () => {
      replaced = true;
    };
    const getConnection = store.getConnection.bind(store);
    store.getConnection = async (subject) => {
      const connection = await getConnection(subject);
      return connection && replaced ? { ...connection, connectionId: "replacement-generation" } : connection;
    };
    if (stage === "transaction fetch")
      bank.getAllAccountTransactions = async () => (replace(), []);
    if (stage === "session status")
      bank.getSession = async () => (replace(), { accounts: ["private-account-one"], access: { valid_until: "2027-02-01T00:00:00Z" } });
    if (stage === "account details")
      bank.getAccountDetails = async () => (replace(), { cash_account_type: "CARD", currency: "EUR" });
    if (stage === "observation lookup") {
      const getObservations = store.getAccountFetchObservations.bind(store);
      store.getAccountFetchObservations = async (connection) => (replace(), getObservations(connection));
    }
    const { call } = await harness(bank, store);
    const { result, content } = await call(tool, tool === "get_connection_status" ? {} : range);
    assert.equal(result.isError, true);
    assert.equal(errorCode(content), "connection_changed");
    assert.equal(content.consent, undefined);
    assert.equal(content.accounts, undefined);
  });

test("classification tools work without a bank connection and reject invalid input before storage", async () => {
  const store = new MemoryStore();
  const { call } = await harness(syntheticBank().bank, store);
  store.getConnection = async () => {
    throw new Error("Classification tools must not read a bank connection");
  };
  assert.equal((await call("upsert_classification_rule", EXAMPLE_RULES[0])).result.isError, undefined);
  const invalid = await call("upsert_classification_rule", { ...EXAMPLE_RULES[1], priority: 1.5 });
  assert.equal(invalid.result.isError, true);
  assert.equal(errorCode(invalid.content), "invalid_request");
  assert.deepEqual(await store.listRules(SUBJECT), [EXAMPLE_RULES[0]]);
  const unknownRef = await call("set_transaction_override", { transaction_ref: `txn_${"a".repeat(43)}`, purpose: "business", project: "ACME", flow_kind: "expense" });
  assert.equal(unknownRef.result.isError, true);
  assert.deepEqual(await store.listOverrides(SUBJECT), []);
  assert.deepEqual((await call("delete_classification_rule", { id: EXAMPLE_RULES[0].id })).content, { id: EXAMPLE_RULES[0].id, deleted: true });
  assert.deepEqual((await call("list_classification_rules")).content, { rules: [], overrides: [] });
});

/** A bank whose account has a stable identification_hash, so refs are strong. */
function strongBank(rows: () => EnableBankingTransaction[], generation = () => 1) {
  const { bank } = syntheticBank();
  bank.getSession = async () => ({ accounts: [`rotating-account-${generation()}`] });
  bank.getAccountDetails = async () => ({ identification_hash: "persistent-bank-account", currency: "EUR", cash_account_type: "CARD" });
  bank.getAllAccountTransactions = async () => rows();
  return bank;
}
const amazon: EnableBankingTransaction = {
  booking_date: "2026-01-15", status: "BOOK", entry_reference: "entry", creditor: { name: "Amazon" },
  credit_debit_indicator: "DBIT", transaction_amount: { amount: "10.00", currency: "EUR" },
};
const fullRow = z.object({
  transaction_ref: z.string(), account_ref: z.string(), purpose: z.string(), project: z.string().nullable(),
  classification_source: z.string(), override_supported: z.boolean(), override_reason: z.string().nullable(),
});

test("strong references and overrides survive a reconnect with a rotated session and account id", async () => {
  let generation = 1;
  const store = await connectedStore();
  const { call } = await harness(strongBank(() => [amazon], () => generation), store);
  const first = (await call("find_transactions", { ...range, detail: "full" })).content;
  const [row] = z.array(fullRow).parse(first.transactions);
  assert.equal(row.override_supported, true);
  assert.equal(row.override_reason, null);
  const saved = await call("set_transaction_override", { transaction_ref: row.transaction_ref, purpose: "business", project: "One off", flow_kind: "expense" });
  assert.equal(saved.result.isError, undefined);
  const oldCursor = (await call("find_transactions", { ...range, limit: 1 })).content.next_cursor;
  generation++;
  await store.saveConnection({ subject: SUBJECT, sessionId: "server-session-2", country: "IE", provider: "Synthetic" });
  const [after] = z.array(fullRow).parse((await call("find_transactions", { ...range, detail: "full", purpose: "business", project: "One off" })).content.transactions);
  assert.equal(after.transaction_ref, row.transaction_ref);
  assert.equal(after.account_ref, row.account_ref);
  assert.equal(after.classification_source, "transaction_override");
  if (typeof oldCursor === "string") assert.equal((await call("find_transactions", { cursor: oldCursor })).result.isError, true);
  const totals = (await call("get_transaction_totals", { ...range, purpose: "business", project: "One off" })).content;
  assert.deepEqual(totals.totals, [{ currency: "EUR", count: 1, debit: "10.00", credit: "0", net: "-10.00" }]);
});

test("duplicate and contradictory strong identities disable overrides, including saved ones", async () => {
  let rows = [amazon];
  const { call } = await harness(strongBank(() => rows));
  const [first] = z.array(fullRow).parse((await call("find_transactions", { ...range, detail: "full" })).content.transactions);
  const labels = { transaction_ref: first.transaction_ref, purpose: "business", project: "ACME", flow_kind: "expense" };
  assert.equal((await call("set_transaction_override", labels)).result.isError, undefined);
  assert.equal((await call("get_transaction_totals", { ...range, purpose: "business" })).content.matched_count, 1);
  rows = [amazon, amazon];
  const duplicates = z.array(fullRow).parse((await call("find_transactions", { ...range, detail: "full" })).content.transactions);
  assert.ok(duplicates.every((row) => !row.override_supported && row.purpose === "unassigned"));
  assert.equal((await call("set_transaction_override", labels)).result.isError, true);
  rows = [{ ...amazon, transaction_amount: { amount: "99", currency: "EUR" } }];
  const [conflict] = z.array(fullRow).parse((await call("find_transactions", { ...range, detail: "full" })).content.transactions);
  assert.equal(conflict.override_supported, false);
  assert.equal(conflict.purpose, "unassigned");
  assert.equal((await call("set_transaction_override", labels)).result.isError, true);
});

test("clearing a one-off restores current merchant rules and is repeatable", async () => {
  const store = await connectedStore();
  const { call } = await harness(strongBank(() => [amazon]), store);
  const rule: FinancialRule = { id: "amazon", merchant_key: "amazon", priority: 100, direction: "debit", except_amount: null, purpose: "personal", project: null, flow_kind: "expense" };
  await call("upsert_classification_rule", rule);
  const read = async () => z.array(fullRow).parse((await call("find_transactions", { ...range, detail: "full" })).content.transactions)[0];
  const { transaction_ref } = await read();
  assert.equal((await call("set_transaction_override", { transaction_ref, purpose: "business", project: "One off", flow_kind: "expense" })).result.isError, undefined);
  await call("upsert_classification_rule", { ...rule, project: "Updated rule" });
  assert.equal((await read()).project, "One off");
  for (const invalid of [{ transaction_ref, labels: null, purpose: "personal" }, { transaction_ref, labels: {} }, { transaction_ref }])
    assert.equal((await call("set_transaction_override", invalid)).result.isError, true);
  assert.equal((await read()).project, "One off");
  for (let attempt = 0; attempt < 2; attempt++) {
    const cleared = await call("set_transaction_override", { transaction_ref, labels: null });
    assert.deepEqual(cleared.content, { override: null });
    const restored = await read();
    assert.deepEqual([restored.purpose, restored.project, restored.classification_source], ["personal", "Updated rule", "user_rule"]);
  }
  assert.equal((await call("get_transaction_totals", { ...range, purpose: "personal" })).content.matched_count, 1);
  await call("delete_classification_rule", { id: rule.id });
  assert.equal((await read()).purpose, "unassigned");
});
