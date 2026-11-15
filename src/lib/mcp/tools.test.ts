import assert from "node:assert/strict";
import test from "node:test";

import { MCP_ACCESS_SCOPE, MCP_CLASSIFICATION_SCOPE } from "./scopes.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { BankApi } from "../banking/reader.js";
import { MemoryStore } from "../store/memory.js";
import {
  CHATGPT_TOOLS,
  createMcpServer,
  safeAccountCurrency,
  safeAccountType,
} from "./tools.js";

test("only exposes recognized account types and currency codes", () => {
  assert.equal(safeAccountType("CACC"), "CACC");
  assert.equal(safeAccountType("CARD"), "CARD");
  assert.equal(safeAccountType("SVGS"), "SVGS");
  assert.equal(safeAccountType("IE12 PRIVATE ACCOUNT"), null);
  assert.equal(safeAccountType(undefined), null);
  assert.equal(safeAccountCurrency("EUR"), "EUR");
  assert.equal(safeAccountCurrency("EUR account 123"), null);
  assert.equal(safeAccountCurrency(undefined), null);
});

test("publishes the banking tool set", () => {
  assert.deepEqual(
    CHATGPT_TOOLS.map((tool) => tool.name),
    [
      "get_connection_status",
      "get_account_summary",
      "summarize_spending",
      "find_transactions",
      "get_transaction_totals",
      "compare_spending_periods",
      "list_classification_rules",
      "get_recurring_transactions",
      "upsert_classification_rule",
      "delete_classification_rule",
      "set_transaction_override",
    ],
  );
});

test("marks every banking tool read-only and OAuth protected", () => {
  for (const tool of CHATGPT_TOOLS) {
    const writing = ["upsert_classification_rule", "delete_classification_rule", "set_transaction_override"].includes(tool.name);
    assert.equal(tool.annotations?.readOnlyHint, !writing);
    assert.equal(tool.annotations?.destructiveHint, tool.name === "delete_classification_rule");
    assert.deepEqual(tool.securitySchemes, [{ scopes: writing ? [MCP_ACCESS_SCOPE, MCP_CLASSIFICATION_SCOPE] : [MCP_ACCESS_SCOPE], type: "oauth2" }]);
    assert.deepEqual(tool._meta?.securitySchemes, tool.securitySchemes);
  }
});

async function connect(
  store: MemoryStore,
  scopes: readonly string[] = [MCP_ACCESS_SCOPE],
) {
  const unreachable = async (): Promise<never> => {
    throw new Error("bank API must not be called");
  };
  const bank: BankApi = {
    getSession: async () => ({ accounts: ["synthetic-account"] }),
    getAccountDetails: async () => ({}),
    getAccountBalances: unreachable,
    getAllAccountTransactions: unreachable,
  };
  const server = createMcpServer(
    "synthetic-subject",
    { store, refKey: store.referenceKey(), scopes },
    bank,
  );
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return client;
}

test("reports the connect fix when no connection is stored", async () => {
  const client = await connect(new MemoryStore());
  const status = await client.callTool({ name: "get_connection_status" });
  assert.deepEqual(status.structuredContent, {
    connected: false,
    fix: "obmcp connect",
    message: "No bank is linked. Run the fix command in a terminal to link your bank.",
  });
  const summary = await client.callTool({ name: "get_account_summary" });
  assert.equal(summary.isError, true);
  assert.deepEqual(
    (summary.structuredContent as { error: unknown }).error,
    {
      code: "not_connected",
      message: "No bank connection exists for this user.",
      fix: "obmcp connect",
    },
  );
});

test("reads the stored connection through the injected bank API", async () => {
  const store = new MemoryStore();
  await store.saveConnection({
    subject: "synthetic-subject",
    sessionId: "synthetic-session",
    country: "IE",
    provider: "Synthetic Bank",
  });
  const client = await connect(store);
  const status = await client.callTool({ name: "get_connection_status" });
  const content = status.structuredContent as Record<string, unknown>;
  assert.equal(status.isError, undefined);
  assert.equal(content.connected, true);
  assert.equal(content.provider, "Synthetic Bank");
  assert.equal(content.fix, "obmcp connect");
  assert.equal("reconnect_url" in content, false);
});

test("persists classification rules in the injected store", async () => {
  const store = new MemoryStore();
  const client = await connect(store, [
    MCP_ACCESS_SCOPE,
    MCP_CLASSIFICATION_SCOPE,
  ]);
  const rule = {
    id: "synthetic-rule",
    priority: 1,
    merchant_text: "Synthetic merchant",
    direction: "debit",
    except_amount: null,
    purpose: "business",
    project: null,
    flow_kind: null,
  };
  await client.callTool({ name: "upsert_classification_rule", arguments: rule });
  assert.deepEqual(await store.listRules("synthetic-subject"), [rule]);
  const listed = await client.callTool({ name: "list_classification_rules" });
  assert.deepEqual(listed.structuredContent, { rules: [rule], overrides: [] });
  const refused = await client.callTool({
    name: "set_transaction_override",
    arguments: {
      transaction_ref: `txn_${"a".repeat(43)}`,
      purpose: "personal",
      project: null,
      flow_kind: null,
    },
  });
  assert.equal(refused.isError, true);
  assert.deepEqual(await store.listOverrides("synthetic-subject"), []);
});

test("bank tools report an unavailable bank with its own fix, while classification still works", async () => {
  const store = new MemoryStore();
  const server = createMcpServer(
    "synthetic-subject",
    {
      store,
      refKey: store.referenceKey(),
      scopes: [MCP_ACCESS_SCOPE, MCP_CLASSIFICATION_SCOPE],
      bankUnavailable: { code: "not_configured", message: "Enable Banking is not configured.", fix: "Set applicationId in config.json." },
    },
  );
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const status = await client.callTool({ name: "get_connection_status" });
  assert.equal((status.structuredContent as { fix: string }).fix, "obmcp connect");
  const summary = await client.callTool({ name: "summarize_spending" });
  assert.equal(summary.isError, true);
  assert.deepEqual((summary.structuredContent as { error: unknown }).error, {
    code: "not_configured",
    message: "Enable Banking is not configured.",
    fix: "Set applicationId in config.json.",
  });
  const listed = await client.callTool({ name: "list_classification_rules" });
  assert.equal(listed.isError, undefined);
});

test("every tool error carries a fix in the published schema", () => {
  for (const tool of CHATGPT_TOOLS) {
    const text = JSON.stringify(tool.outputSchema);
    assert.match(text, /"fix"/, tool.name);
    assert.doesNotMatch(text, /reconnect_url|connect_url/, tool.name);
  }
});

test("classification writes without write:classifications return insufficient_scope", async () => {
  const store = new MemoryStore();
  const client = await connect(store, [MCP_ACCESS_SCOPE]);
  const result = await client.callTool({
    name: "upsert_classification_rule",
    arguments: { id: "synthetic-rule", priority: 1, merchant_text: "Synthetic merchant", direction: "debit", except_amount: null, purpose: "business", project: null, flow_kind: null },
  });
  assert.equal(result.isError, true);
  assert.equal((result.structuredContent as { error: { code: string } }).error.code, "insufficient_scope");
  assert.deepEqual(await store.listRules("synthetic-subject"), []);
});
