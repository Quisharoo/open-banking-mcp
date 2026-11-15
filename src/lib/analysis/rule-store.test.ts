import assert from "node:assert/strict";
import test from "node:test";

import { MemoryStore } from "../store/memory.js";
import type { TransactionOverride } from "./classification.js";
import { listTransactionOverrides } from "./rule-store.js";

const SUBJECT = "rule-store-subject";
const REF = `txn_${"a".repeat(43)}`;

test("listTransactionOverrides rejects a malformed stored override", async () => {
  const store = new MemoryStore();
  await store.observeIdentities(SUBJECT, [
    { transaction_ref: REF, evidence: "e1", supported: true },
  ]);
  await store.setOverride(SUBJECT, {
    transaction_ref: REF,
    purpose: "not-a-purpose",
    project: null,
    flow_kind: null,
  } as unknown as TransactionOverride);
  await assert.rejects(listTransactionOverrides(store, SUBJECT));
});
