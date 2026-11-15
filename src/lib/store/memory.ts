import { randomUUID } from "node:crypto";

import type {
  FinancialRule,
  TransactionOverride,
} from "../analysis/classification.js";
import {
  compareObservations,
  fetchKey,
  isBroaderSuccess,
  mergeObservedIdentity,
  type StoredFetch,
} from "./merge.js";
import type {
  AccountFetchObservation,
  BankConnection,
  FetchAttempt,
  FetchRequest,
  FetchResult,
  ObservedIdentity,
  SaveConnectionInput,
  Store,
} from "./types.js";

interface SubjectState {
  connection: BankConnection | null;
  fetches: Map<string, StoredFetch>;
  rules: Map<string, FinancialRule>;
  overrides: Map<string, TransactionOverride>;
  identities: Map<string, ObservedIdentity>;
}

/** Plain, JSON-safe copy of a MemoryStore's state. Session ids are plaintext. */
export interface SubjectSnapshot {
  subject: string;
  connection: BankConnection | null;
  fetches: StoredFetch[];
  rules: FinancialRule[];
  overrides: TransactionOverride[];
  identities: ObservedIdentity[];
}

/**
 * In-process Store. Every method mutates state synchronously before its
 * returned promise settles, so each call is atomic with respect to others.
 */
export class MemoryStore implements Store {
  readonly #subjects = new Map<string, SubjectState>();
  readonly #referenceKey: Buffer;

  /** `referenceKey` defaults to a fixed test key; pass one to vary it. */
  constructor(options: { referenceKey?: Buffer } = {}) {
    this.#referenceKey = options.referenceKey ?? Buffer.alloc(32, 7);
  }

  /** HMAC key for classification references (see FileStore.referenceKey). */
  referenceKey(): Buffer {
    return this.#referenceKey;
  }

  static fromSnapshot(snapshot: readonly SubjectSnapshot[]): MemoryStore {
    const store = new MemoryStore();
    for (const row of structuredClone(snapshot))
      store.#subjects.set(row.subject, {
        connection: row.connection,
        fetches: new Map(
          row.fetches.map((stored) => [
            fetchKey(stored.observation.account_ref, stored.observation.resource),
            stored,
          ]),
        ),
        rules: new Map(row.rules.map((rule) => [rule.id, rule])),
        overrides: new Map(
          row.overrides.map((override) => [override.transaction_ref, override]),
        ),
        identities: new Map(
          row.identities.map((identity) => [identity.transaction_ref, identity]),
        ),
      });
    return store;
  }

  /** Copies the state, omitting subjects that hold nothing. */
  toSnapshot(): SubjectSnapshot[] {
    return structuredClone(
      [...this.#subjects]
        .map(([subject, state]) => ({
          subject,
          connection: state.connection,
          fetches: [...state.fetches.values()],
          rules: [...state.rules.values()],
          overrides: [...state.overrides.values()],
          identities: [...state.identities.values()],
        }))
        .filter(
          (row) =>
            row.connection ||
            row.fetches.length ||
            row.rules.length ||
            row.overrides.length ||
            row.identities.length,
        ),
    );
  }

  #state(subject: string): SubjectState {
    let state = this.#subjects.get(subject);
    if (!state) {
      state = {
        connection: null,
        fetches: new Map(),
        rules: new Map(),
        overrides: new Map(),
        identities: new Map(),
      };
      this.#subjects.set(subject, state);
    }
    return state;
  }

  #isCurrent(connection: Pick<BankConnection, "subject" | "connectionId">) {
    return (
      this.#subjects.get(connection.subject)?.connection?.connectionId ===
      connection.connectionId
    );
  }

  async getConnection(subject: string): Promise<BankConnection | null> {
    const connection = this.#subjects.get(subject)?.connection;
    return connection ? { ...connection } : null;
  }

  async saveConnection(input: SaveConnectionInput): Promise<void> {
    this.#state(input.subject).connection = {
      subject: input.subject,
      connectionId: randomUUID(),
      connectedAt: new Date().toISOString(),
      consentExpiresAt: input.consentExpiresAt ?? null,
      country: input.country,
      provider: input.provider,
      sessionId: input.sessionId,
    };
  }

  async deleteConnection(
    subject: string,
    expectedSessionId: string,
  ): Promise<boolean> {
    const state = this.#subjects.get(subject);
    if (state?.connection?.sessionId !== expectedSessionId) return false;
    state.connection = null;
    state.fetches.clear();
    return true;
  }

  async updateConsentExpiry(
    connection: BankConnection,
    expiresAt: string | null,
  ): Promise<void> {
    if (!this.#isCurrent(connection)) return;
    const state = this.#state(connection.subject);
    if (state.connection) state.connection.consentExpiresAt = expiresAt;
  }

  async beginAccountFetch(
    attempt: FetchAttempt,
    request: FetchRequest,
  ): Promise<boolean> {
    if (!this.#isCurrent(attempt.connection)) return false;
    const fetches = this.#state(attempt.connection.subject).fetches;
    const key = fetchKey(attempt.accountRef, attempt.resource);
    const previous = fetches.get(key);
    const sameConnection =
      previous?.connectionId === attempt.connection.connectionId;
    fetches.set(key, {
      connectionId: attempt.connection.connectionId,
      attemptId: attempt.attemptId,
      observation: {
        account_ref: attempt.accountRef,
        resource: attempt.resource,
        last_attempt_at: new Date().toISOString(),
        last_result: "running",
        error_code: null,
        request: structuredClone(request),
        last_success: sameConnection
          ? previous.observation.last_success
          : null,
        broad_success: sameConnection
          ? (previous.observation.broad_success ?? null)
          : null,
      },
    });
    return true;
  }

  async finishAccountFetch(
    attempt: FetchAttempt,
    result: FetchResult,
  ): Promise<void> {
    if (!this.#isCurrent(attempt.connection)) return;
    const stored = this.#state(attempt.connection.subject).fetches.get(
      fetchKey(attempt.accountRef, attempt.resource),
    );
    if (stored?.connectionId !== attempt.connection.connectionId) return;
    const success = "success" in result ? structuredClone(result.success) : null;
    const observation = stored.observation;
    if (stored.attemptId === attempt.attemptId) {
      observation.last_result = success ? "success" : "failed";
      observation.error_code = "errorCode" in result ? result.errorCode : null;
      if (success) observation.last_success = success;
    }
    if (
      success &&
      isBroaderSuccess(attempt.resource, observation.broad_success, success)
    )
      observation.broad_success = success;
  }

  async getAccountFetchObservations(
    connection: Pick<BankConnection, "subject" | "connectionId">,
  ): Promise<AccountFetchObservation[]> {
    if (!this.#isCurrent(connection)) return [];
    return [...this.#state(connection.subject).fetches.values()]
      .filter((stored) => stored.connectionId === connection.connectionId)
      .map((stored) => structuredClone(stored.observation))
      .sort(compareObservations);
  }

  async listRules(subject: string): Promise<FinancialRule[]> {
    return [...(this.#subjects.get(subject)?.rules.values() ?? [])].map(
      (rule) => structuredClone(rule),
    );
  }

  async upsertRule(subject: string, rule: FinancialRule): Promise<void> {
    this.#state(subject).rules.set(rule.id, structuredClone(rule));
  }

  async deleteRule(subject: string, id: string): Promise<boolean> {
    return this.#subjects.get(subject)?.rules.delete(id) ?? false;
  }

  async listOverrides(subject: string): Promise<TransactionOverride[]> {
    return [...(this.#subjects.get(subject)?.overrides.values() ?? [])].map(
      (override) => ({ ...override }),
    );
  }

  async setOverride(
    subject: string,
    override: TransactionOverride,
  ): Promise<void> {
    this.#state(subject).overrides.set(override.transaction_ref, {
      ...override,
    });
  }

  async deleteOverride(
    subject: string,
    transactionRef: string,
  ): Promise<boolean> {
    return (
      this.#subjects.get(subject)?.overrides.delete(transactionRef) ?? false
    );
  }

  async observeIdentities(
    subject: string,
    identities: readonly ObservedIdentity[],
  ): Promise<void> {
    if (!identities.length) return;
    const stored = this.#state(subject).identities;
    for (const identity of identities)
      stored.set(
        identity.transaction_ref,
        mergeObservedIdentity(stored.get(identity.transaction_ref), identity),
      );
  }

  async getIdentities(subject: string): Promise<ObservedIdentity[]> {
    return [...(this.#subjects.get(subject)?.identities.values() ?? [])].map(
      (identity) => ({ ...identity }),
    );
  }
}
