import assert from "node:assert/strict";
import test from "node:test";
import {
  BankReadError,
  bankDependencies,
  CONSENT_EXPIRING_DAYS,
  consentStatus,
  readBankAccounts,
  validateBalances,
  validateTransactions,
  type BankDependencies,
} from "./reader.js";
import { detectRecurring } from "../analysis/recurring.js";
import type { EnableBankingTransaction } from "../enable-banking/types.js";
import { accountRef } from "../mcp/transaction-query.js";
import { MemoryStore } from "../store/memory.js";
import { TransactionInputError } from "../transactions.js";
const now = Date.parse("2026-11-13T00:00:00Z");
test("14-day consent warning boundaries distinguish unknown, expiring, active and expired", () => {
  assert.equal(CONSENT_EXPIRING_DAYS, 14);
  assert.equal(
    consentStatus(new Date(now + 8 * 86400000).toISOString(), now).warning,
    "Bank consent expires within 14 days. Reconnect soon.",
  );
  assert.equal(consentStatus(null, now).state, "unknown");
  assert.equal(
    consentStatus(new Date(now).toISOString(), now).state,
    "expired",
  );
  assert.equal(
    consentStatus(new Date(now - 1).toISOString(), now).state,
    "expired",
  );
  assert.equal(
    consentStatus(new Date(now + 1).toISOString(), now).state,
    "expiring",
  );
  assert.equal(
    consentStatus(new Date(now + 14 * 86400000).toISOString(), now).state,
    "expiring",
  );
  assert.equal(
    consentStatus(new Date(now + 14 * 86400000 + 1).toISOString(), now).state,
    "active",
  );
});

const session = { accounts: ["private-account"] };
const scope = {
  subject: "test-subject",
  sessionId: "private-session",
  refKey: Buffer.alloc(32, 5),
};
const range = { dateFrom: "2026-08-01", dateTo: "2026-11-13" };
function charges(): EnableBankingTransaction[] {
  return ["2026-08-01", "2026-09-01", "2026-10-01"].map((date) => ({
    status: "BOOK",
    booking_date: date,
    credit_debit_indicator: "DBIT",
    creditor: { name: "Recurring service" },
    transaction_amount: { amount: "10.00", currency: "EUR" },
  }));
}
async function setup() {
  const store = new MemoryStore();
  await store.saveConnection({
    subject: scope.subject,
    sessionId: scope.sessionId,
    country: "IE",
    provider: "Synthetic",
  });
  const connection = await store.getConnection(scope.subject);
  assert.ok(connection);
  const deps: BankDependencies = bankDependencies(store, {
    getSession: async () => session,
    getAccountDetails: async () => ({}),
    getAccountBalances: async () => [],
    getAllAccountTransactions: async () => charges(),
  }, scope.refKey);
  return { connection, deps };
}
test("bank dates accept null as absent while requiring a transaction date", () => {
  const transaction = charges()[0];
  for (const field of ["booking_date", "value_date", "transaction_date"] as const) {
    assert.doesNotThrow(() =>
      validateTransactions([
        {
          ...transaction,
          booking_date: null,
          value_date: null,
          transaction_date: null,
          [field]: "2026-08-01",
        },
      ]),
    );
  }
  for (const absent of [undefined, null]) {
    assert.throws(
      () =>
        validateTransactions([
          {
            ...transaction,
            booking_date: absent,
            value_date: absent,
            transaction_date: absent,
          },
        ]),
      TransactionInputError,
    );
    assert.doesNotThrow(() =>
      validateBalances([
        {
          balance_amount: { amount: "10.00", currency: "EUR" },
          reference_date: absent,
          last_change_date_time: absent,
        },
      ]),
    );
  }
});
test("malformed non-null optional bank dates remain invalid", () => {
  for (const invalid of ["", "not-a-date", "2026-02-30"]) {
    for (const field of ["booking_date", "value_date", "transaction_date"] as const) {
      assert.throws(
        () =>
          validateTransactions([
            { ...charges()[0], value_date: "2026-08-01", [field]: invalid },
          ]),
        TransactionInputError,
      );
    }
    assert.throws(
      () =>
        validateBalances([
          {
            balance_amount: { amount: "10.00", currency: "EUR" },
            reference_date: invalid,
            last_change_date_time: null,
          },
        ]),
      TransactionInputError,
    );
  }
  for (const invalid of ["", "not-a-timestamp"]) {
    assert.throws(
      () =>
        validateBalances([
          {
            balance_amount: { amount: "10.00", currency: "EUR" },
            reference_date: null,
            last_change_date_time: invalid,
          },
        ]),
      TransactionInputError,
    );
  }
});
for (const concurrentResult of ["success", "failed"] as const)
  test(`successful request keeps its own coverage after a newer historical fetch ${concurrentResult}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(now) });
    const { connection, deps } = await setup();
    const started = Promise.withResolvers<void>();
    const pendingRows = Promise.withResolvers<EnableBankingTransaction[]>();
    deps.getAllAccountTransactions = async (_accountId, query) => {
      if (query?.dateTo === range.dateTo) {
        started.resolve();
        return pendingRows.promise;
      }
      if (concurrentResult === "failed")
        throw new Error("Synthetic provider failure");
      return charges();
    };
    const current = readBankAccounts(connection, session, deps, range);
    await started.promise;
    try {
      const historical = readBankAccounts(connection, session, deps, {
        ...range,
        dateTo: "2026-10-31",
      });
      if (concurrentResult === "failed")
        await assert.rejects(historical, BankReadError);
      else await historical;
    } finally {
      pendingRows.resolve(charges());
    }
    const result = await current;
    assert.equal(result.dataStatus[0].last_result, concurrentResult);
    assert.equal(result.dataStatus[0].request.date_to, "2026-10-31");
    assert.equal(
      result.transactionEvidence[0].account_ref,
      accountRef(scope, "private-account"),
    );
    assert.equal(result.transactionEvidence[0].coverage.date_to, "2026-11-13");
    assert.equal(result.transactionEvidence[0].coverage.returned_count, 3);
    const [recurring] = detectRecurring(
      result.accounts,
      [],
      {},
      scope,
      result.transactionEvidence,
      now,
    );
    assert.equal(recurring.overdue_not_observed, true);
    assert.equal(recurring.evidence_reason, null);
  });
test("a failed account prevents a partial request from returning recurrence evidence", async () => {
  const { connection, deps } = await setup();
  deps.getAllAccountTransactions = async (accountId) => {
    if (accountId === "failed-account")
      throw new Error("Synthetic provider failure");
    return charges();
  };
  await assert.rejects(
    readBankAccounts(
      connection,
      { accounts: ["private-account", "failed-account"] },
      deps,
      range,
    ),
    (error: unknown) => {
      assert.ok(error instanceof BankReadError);
      assert.equal(error.code, "bank_unavailable");
      assert.deepEqual(error.dataStatus.map((row) => row.last_result).sort(), [
        "failed",
        "success",
      ]);
      assert.equal("transactionEvidence" in error, false);
      return true;
    },
  );
});

for (const balances of [false, true])
  for (const failed of [false, true])
    test(`read observations exclude other accounts and resources with balances=${balances} and failed=${failed}`, async () => {
      const { connection, deps } = await setup();
      const linked = { accounts: ["private-account", "unselected-account"] };
      await readBankAccounts(
        connection,
        { accounts: [...linked.accounts, "orphan-account"] },
        deps,
        range,
        undefined,
        "all",
        true,
      );
      const before = await deps.getAccountFetchObservations(connection);
      const selectedRef = accountRef(scope, "private-account");
      if (failed)
        deps.getAllAccountTransactions = async () => {
          throw new Error("Synthetic provider failure");
        };
      const result = await readBankAccounts(
        connection,
        linked,
        deps,
        range,
        [selectedRef],
        "BOOK",
        balances,
      ).catch((error: unknown) => {
        assert.ok(error instanceof BankReadError);
        assert.equal(error.code, "bank_unavailable");
        assert.equal(failed, true);
        return error;
      });
      assert.equal(result instanceof BankReadError, failed);
      assert.deepEqual(
        result.dataStatus.map((row) => [row.account_ref, row.resource]),
        balances
          ? [[selectedRef, "balances"], [selectedRef, "transactions"]]
          : [[selectedRef, "transactions"]],
      );
      const isSelectedTransactions = (row: (typeof before)[number]) =>
        row.account_ref === selectedRef && row.resource === "transactions";
      const transaction = result.dataStatus.find(isSelectedTransactions);
      assert.ok(transaction);
      assert.equal(transaction.last_result, failed ? "failed" : "success");
      assert.equal(transaction.request.status, "BOOK");
      assert.equal(transaction.last_success?.returned_count, 3);
      if (failed)
        assert.deepEqual(
          transaction.last_success,
          before.find(isSelectedTransactions)?.last_success,
        );
      const persisted = await deps.getAccountFetchObservations(connection);
      assert.equal(persisted.length, before.length);
      assert.deepEqual(
        persisted.filter((row) => row.account_ref !== selectedRef),
        before.filter((row) => row.account_ref !== selectedRef),
      );
      if (!balances)
        assert.deepEqual(
          persisted.filter((row) => row.resource === "balances"),
          before.filter((row) => row.resource === "balances"),
        );
    });
