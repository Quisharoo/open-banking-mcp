import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type {
  FinancialRule,
  TransactionOverride,
} from "../analysis/classification.js";
import type {
  BankConnection,
  FetchAttempt,
  FetchRequest,
  FetchSuccess,
  SaveConnectionInput,
  Store,
} from "./types.js";

const SUBJECT = "contract-subject";
const OTHER = "contract-other";

function input(sessionId: string, subject = SUBJECT): SaveConnectionInput {
  return { subject, sessionId, country: "IE", provider: "Synthetic Bank" };
}

function rule(id: string, priority = 0): FinancialRule {
  return {
    id,
    priority,
    merchant_text: "Synthetic merchant",
    direction: "debit",
    except_amount: null,
    purpose: "business",
    project: null,
    flow_kind: null,
  };
}

function ref(char: string) {
  return `txn_${char.repeat(43)}`;
}

function override(transactionRef: string): TransactionOverride {
  return {
    transaction_ref: transactionRef,
    purpose: "personal",
    project: null,
    flow_kind: null,
  };
}

const request: FetchRequest = {
  date_from: "2026-08-01",
  date_to: "2026-11-13",
  status: "all",
};

function success(
  overrides: Partial<FetchSuccess> = {},
): FetchSuccess {
  return {
    ...request,
    completed_at: "2026-11-13T00:00:00.000Z",
    pagination_complete: true,
    history_complete: "unknown",
    returned_count: 3,
    earliest_transaction_date: "2026-08-01",
    latest_transaction_date: "2026-10-01",
    latest_booked_transaction_date: "2026-10-01",
    ...overrides,
  };
}

function attempt(
  connection: BankConnection,
  attemptId: string,
  resource: FetchAttempt["resource"] = "transactions",
): FetchAttempt {
  return {
    connection: {
      subject: connection.subject,
      connectionId: connection.connectionId,
    },
    accountRef: "acc_contract",
    resource,
    attemptId,
  };
}

async function connected(store: Store, sessionId = "old-session") {
  await store.saveConnection(input(sessionId));
  const connection = await store.getConnection(SUBJECT);
  assert.ok(connection);
  return connection;
}

/** Behaviour every Store implementation must satisfy. */
export function storeContract(name: string, make: () => Promise<Store>) {
  describe(`${name} satisfies the Store contract`, () => {
    describe("connections", () => {
      test("get returns null when nothing is saved", async () => {
        const store = await make();
        assert.equal(await store.getConnection(SUBJECT), null);
      });

      test("save then get returns the connection", async () => {
        const store = await make();
        await store.saveConnection({
          ...input("old-session"),
          consentExpiresAt: "2027-01-01T00:00:00.000Z",
        });
        const connection = await store.getConnection(SUBJECT);
        assert.ok(connection);
        assert.equal(connection.subject, SUBJECT);
        assert.equal(connection.sessionId, "old-session");
        assert.equal(connection.country, "IE");
        assert.equal(connection.provider, "Synthetic Bank");
        assert.equal(connection.consentExpiresAt, "2027-01-01T00:00:00.000Z");
        assert.equal(typeof connection.connectionId, "string");
        assert.ok(connection.connectionId.length > 0);
        assert.ok(Number.isFinite(Date.parse(connection.connectedAt)));
        assert.equal(await store.getConnection(OTHER), null);
      });

      test("consent expiry defaults to null", async () => {
        const store = await make();
        const connection = await connected(store);
        assert.equal(connection.consentExpiresAt, null);
      });

      test("save twice replaces the connection and changes connectionId", async () => {
        const store = await make();
        const first = await connected(store, "old-session");
        const second = await connected(store, "new-session");
        assert.equal(second.sessionId, "new-session");
        assert.notEqual(second.connectionId, first.connectionId);
      });

      test("returned connections are copies", async () => {
        const store = await make();
        const connection = await connected(store);
        connection.sessionId = "mutated";
        assert.equal(
          (await store.getConnection(SUBJECT))?.sessionId,
          "old-session",
        );
      });

      test("updateConsentExpiry updates only the current connection", async () => {
        const store = await make();
        const stale = await connected(store, "old-session");
        await connected(store, "new-session");
        await store.updateConsentExpiry(stale, "2027-02-01T00:00:00.000Z");
        assert.equal((await store.getConnection(SUBJECT))?.consentExpiresAt, null);
        const current = await store.getConnection(SUBJECT);
        assert.ok(current);
        await store.updateConsentExpiry(current, "2027-03-01T00:00:00.000Z");
        assert.equal(
          (await store.getConnection(SUBJECT))?.consentExpiresAt,
          "2027-03-01T00:00:00.000Z",
        );
        await store.updateConsentExpiry(current, null);
        assert.equal((await store.getConnection(SUBJECT))?.consentExpiresAt, null);
      });
    });

    describe("disconnect", () => {
      test("removes the matching saved connection", async () => {
        const store = await make();
        await connected(store, "old-session");
        assert.equal(await store.deleteConnection(SUBJECT, "old-session"), true);
        assert.equal(await store.getConnection(SUBJECT), null);
      });

      test("with a stale session id returns false and keeps the connection", async () => {
        const store = await make();
        await connected(store, "old-session");
        assert.equal(await store.deleteConnection(SUBJECT, "stale-session"), false);
        assert.equal(
          (await store.getConnection(SUBJECT))?.sessionId,
          "old-session",
        );
      });

      test("preserves a replacement saved before the delete", async () => {
        const store = await make();
        await connected(store, "old-session");
        await connected(store, "new-session");
        assert.equal(await store.deleteConnection(SUBJECT, "old-session"), false);
        assert.equal(
          (await store.getConnection(SUBJECT))?.sessionId,
          "new-session",
        );
      });

      for (const order of ["delete-first", "save-first"] as const)
        test(`preserves a replacement saved concurrently with the delete (${order})`, async () => {
          const store = await make();
          await connected(store, "old-session");
          const remove = () => store.deleteConnection(SUBJECT, "old-session");
          const replace = () => store.saveConnection(input("new-session"));
          const [deleted] =
            order === "delete-first"
              ? await Promise.all([remove(), replace()])
              : await Promise.all([replace(), remove()]).then(
                  ([, value]) => [value] as const,
                );
          assert.equal(typeof deleted, "boolean");
          assert.equal(
            (await store.getConnection(SUBJECT))?.sessionId,
            "new-session",
          );
        });

      test("ignores an already absent connection", async () => {
        const store = await make();
        assert.equal(await store.deleteConnection(SUBJECT, "old-session"), false);
        assert.equal(await store.getConnection(SUBJECT), null);
      });

      test("a re-saved connection sees none of the deleted connection's observations", async () => {
        const store = await make();
        const deleted = await connected(store);
        assert.equal(await store.beginAccountFetch(attempt(deleted, "a"), request), true);
        assert.equal(await store.deleteConnection(SUBJECT, "old-session"), true);
        assert.deepEqual(await store.getAccountFetchObservations(deleted), []);
        const resaved = await connected(store, "old-session");
        assert.notEqual(resaved.connectionId, deleted.connectionId);
        assert.deepEqual(await store.getAccountFetchObservations(deleted), []);
        assert.deepEqual(await store.getAccountFetchObservations(resaved), []);
      });
    });

    describe("fetch observations", () => {
      test("begin and finish round-trip into observations", async () => {
        const store = await make();
        const connection = await connected(store);
        const first = attempt(connection, "attempt-1");
        assert.equal(await store.beginAccountFetch(first, request), true);
        let [observation] = await store.getAccountFetchObservations(connection);
        assert.equal(observation.account_ref, "acc_contract");
        assert.equal(observation.resource, "transactions");
        assert.equal(observation.last_result, "running");
        assert.equal(observation.error_code, null);
        assert.deepEqual(observation.request, request);
        assert.equal(observation.last_success, null);
        assert.ok(Number.isFinite(Date.parse(observation.last_attempt_at)));

        await store.finishAccountFetch(first, { success: success() });
        [observation] = await store.getAccountFetchObservations(connection);
        assert.equal(observation.last_result, "success");
        assert.deepEqual(observation.last_success, success());
        assert.deepEqual(observation.broad_success, success());

        const second = attempt(connection, "attempt-2");
        assert.equal(await store.beginAccountFetch(second, request), true);
        await store.finishAccountFetch(second, { errorCode: "bank_unavailable" });
        const observations = await store.getAccountFetchObservations(connection);
        assert.equal(observations.length, 1);
        assert.equal(observations[0].last_result, "failed");
        assert.equal(observations[0].error_code, "bank_unavailable");
        assert.deepEqual(observations[0].last_success, success());
      });

      test("keeps one observation per account and resource", async () => {
        const store = await make();
        const connection = await connected(store);
        await store.beginAccountFetch(attempt(connection, "t"), request);
        await store.beginAccountFetch(
          attempt(connection, "b", "balances"),
          { date_from: null, date_to: null, status: null },
        );
        await store.beginAccountFetch(attempt(connection, "t2"), request);
        const rows = await store.getAccountFetchObservations(connection);
        assert.deepEqual(
          rows.map((row) => row.resource).sort(),
          ["balances", "transactions"],
        );
      });

      test("observations are ordered by account_ref, then resource", async () => {
        const store = await make();
        const connection = await connected(store);
        const noRange = { date_from: null, date_to: null, status: null };
        const on = (
          accountRef: string,
          resource: FetchAttempt["resource"],
        ): FetchAttempt => ({ ...attempt(connection, accountRef + resource, resource), accountRef });
        await store.beginAccountFetch(on("acc_b", "transactions"), request);
        await store.beginAccountFetch(on("acc_a", "transactions"), request);
        await store.beginAccountFetch(on("acc_b", "balances"), noRange);
        await store.beginAccountFetch(on("acc_a", "balances"), noRange);
        const rows = await store.getAccountFetchObservations(connection);
        assert.deepEqual(
          rows.map((row) => [row.account_ref, row.resource]),
          [
            ["acc_a", "balances"],
            ["acc_a", "transactions"],
            ["acc_b", "balances"],
            ["acc_b", "transactions"],
          ],
        );
      });

      test("a superseded attempt cannot overwrite the newer result", async () => {
        const store = await make();
        const connection = await connected(store);
        const older = attempt(connection, "older");
        const newer = attempt(connection, "newer");
        await store.beginAccountFetch(older, request);
        await store.beginAccountFetch(newer, request);
        await store.finishAccountFetch(older, { errorCode: "bank_unavailable" });
        const [observation] = await store.getAccountFetchObservations(connection);
        assert.equal(observation.last_result, "running");
        assert.equal(observation.error_code, null);
      });

      test("begin refuses a replaced connection and hides its observations", async () => {
        const store = await make();
        const stale = await connected(store, "old-session");
        await store.beginAccountFetch(attempt(stale, "a"), request);
        await store.finishAccountFetch(attempt(stale, "a"), { success: success() });
        const current = await connected(store, "new-session");
        assert.equal(await store.beginAccountFetch(attempt(stale, "b"), request), false);
        assert.deepEqual(await store.getAccountFetchObservations(stale), []);
        assert.deepEqual(await store.getAccountFetchObservations(current), []);
        assert.equal(await store.beginAccountFetch(attempt(current, "c"), request), true);
        const [observation] = await store.getAccountFetchObservations(current);
        assert.equal(observation.last_success, null);
        assert.equal(observation.broad_success ?? null, null);
      });

      test("begin refuses when no connection exists", async () => {
        const store = await make();
        const ghost: BankConnection = {
          subject: SUBJECT,
          connectionId: "ghost",
          sessionId: "ghost",
          connectedAt: "2026-01-01T00:00:00.000Z",
          consentExpiresAt: null,
          country: "IE",
          provider: "Synthetic Bank",
        };
        assert.equal(await store.beginAccountFetch(attempt(ghost, "a"), request), false);
      });

      test("broad_success keeps the widest recent coverage", async () => {
        const store = await make();
        const connection = await connected(store);
        const wide = attempt(connection, "wide");
        await store.beginAccountFetch(wide, request);
        await store.finishAccountFetch(wide, { success: success() });
        const narrow = attempt(connection, "narrow");
        const narrowRequest = { ...request, date_from: "2026-11-01" };
        await store.beginAccountFetch(narrow, narrowRequest);
        await store.finishAccountFetch(narrow, {
          success: success({
            ...narrowRequest,
            completed_at: "2026-11-14T00:00:00.000Z",
          }),
        });
        const [observation] = await store.getAccountFetchObservations(connection);
        assert.equal(observation.last_success?.date_from, "2026-11-01");
        assert.equal(observation.broad_success?.date_from, "2026-08-01");

        const wider = attempt(connection, "wider");
        const widerRequest = { ...request, date_from: "2026-07-01" };
        await store.beginAccountFetch(wider, widerRequest);
        await store.finishAccountFetch(wider, {
          success: success({
            ...widerRequest,
            completed_at: "2026-11-15T00:00:00.000Z",
          }),
        });
        const [latest] = await store.getAccountFetchObservations(connection);
        assert.equal(latest.broad_success?.date_from, "2026-07-01");
      });

      test("returned observations are copies", async () => {
        const store = await make();
        const connection = await connected(store);
        await store.beginAccountFetch(attempt(connection, "a"), request);
        const [observation] = await store.getAccountFetchObservations(connection);
        observation.request.status = "mutated";
        const [again] = await store.getAccountFetchObservations(connection);
        assert.equal(again.request.status, "all");
      });
    });

    describe("rules", () => {
      test("upsertRule then listRules returns it", async () => {
        const store = await make();
        await store.upsertRule(SUBJECT, rule("rule-a"));
        assert.deepEqual(await store.listRules(SUBJECT), [rule("rule-a")]);
        assert.deepEqual(await store.listRules(OTHER), []);
      });

      test("upsertRule replaces a rule with the same id", async () => {
        const store = await make();
        await store.upsertRule(SUBJECT, rule("rule-a", 1));
        await store.upsertRule(SUBJECT, rule("rule-a", 2));
        assert.deepEqual(await store.listRules(SUBJECT), [rule("rule-a", 2)]);
      });

      test("deleteRule returns false for an unknown id", async () => {
        const store = await make();
        await store.upsertRule(OTHER, rule("rule-a"));
        assert.equal(await store.deleteRule(SUBJECT, "rule-a"), false);
        assert.equal((await store.listRules(OTHER)).length, 1);
      });

      test("deleteRule removes a known rule", async () => {
        const store = await make();
        await store.upsertRule(SUBJECT, rule("rule-a"));
        await store.upsertRule(SUBJECT, rule("rule-b"));
        assert.equal(await store.deleteRule(SUBJECT, "rule-a"), true);
        assert.deepEqual(await store.listRules(SUBJECT), [rule("rule-b")]);
      });
    });

    describe("overrides and identities", () => {
      test("setOverride then listOverrides returns it, deleteOverride clears it", async () => {
        const store = await make();
        await store.setOverride(SUBJECT, override(ref("a")));
        await store.setOverride(SUBJECT, { ...override(ref("a")), purpose: "business" });
        assert.deepEqual(await store.listOverrides(SUBJECT), [
          { ...override(ref("a")), purpose: "business" },
        ]);
        assert.deepEqual(await store.listOverrides(OTHER), []);
        assert.equal(await store.deleteOverride(SUBJECT, ref("a")), true);
        assert.equal(await store.deleteOverride(SUBJECT, ref("a")), false);
        assert.deepEqual(await store.listOverrides(SUBJECT), []);
      });

      test("observeIdentities records and merges identities", async () => {
        const store = await make();
        await store.observeIdentities(SUBJECT, [
          { transaction_ref: ref("a"), evidence: "e1", supported: true },
          { transaction_ref: ref("b"), evidence: "e1", supported: true },
          { transaction_ref: ref("c"), evidence: "e1", supported: false },
        ]);
        await store.observeIdentities(SUBJECT, [
          { transaction_ref: ref("a"), evidence: "e1", supported: true },
          { transaction_ref: ref("b"), evidence: "e2", supported: true },
          { transaction_ref: ref("c"), evidence: "e1", supported: true },
        ]);
        const identities = await store.getIdentities(SUBJECT);
        const byRef = new Map(identities.map((row) => [row.transaction_ref, row]));
        assert.equal(identities.length, 3);
        assert.deepEqual(byRef.get(ref("a")), {
          transaction_ref: ref("a"),
          evidence: "e1",
          supported: true,
        });
        assert.equal(byRef.get(ref("b"))?.supported, false);
        assert.equal(byRef.get(ref("b"))?.evidence, "e1");
        assert.equal(byRef.get(ref("c"))?.supported, false);
        assert.deepEqual(await store.getIdentities(OTHER), []);
      });
    });
  });
}
