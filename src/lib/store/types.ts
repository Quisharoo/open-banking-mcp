import { z } from "zod";

import type {
  FinancialRule,
  TransactionOverride,
} from "../analysis/classification.js";

export interface BankConnection {
  connectionId: string;
  connectedAt: string;
  consentExpiresAt: string | null;
  country: string;
  provider: string;
  /** Plaintext Enable Banking session id. Stores encrypt it at rest if they persist it. */
  sessionId: string;
  subject: string;
}

export interface SaveConnectionInput {
  consentExpiresAt?: string | null;
  country: string;
  provider: string;
  sessionId: string;
  subject: string;
}

export const fetchRequestSchema = z.object({
  date_from: z.string().nullable(),
  date_to: z.string().nullable(),
  status: z.string().nullable(),
});
export const fetchSuccessSchema = z.object({
  ...fetchRequestSchema.shape,
  completed_at: z.string(),
  pagination_complete: z.literal(true),
  history_complete: z.literal("unknown"),
  returned_count: z.number().int().nonnegative(),
  earliest_transaction_date: z.string().nullable(),
  latest_transaction_date: z.string().nullable(),
  latest_booked_transaction_date: z.string().nullable(),
});
export const accountFetchObservationSchema = z.object({
  account_ref: z.string(),
  resource: z.enum(["balances", "transactions"]),
  last_attempt_at: z.union([z.string(), z.date()]).transform(toIsoString),
  last_result: z.enum(["running", "success", "failed"]),
  error_code: z.string().nullable(),
  request: fetchRequestSchema,
  last_success: fetchSuccessSchema.nullable(),
  broad_success: fetchSuccessSchema.nullable().optional(),
});
export type FetchRequest = z.infer<typeof fetchRequestSchema>;
export type FetchSuccess = z.infer<typeof fetchSuccessSchema>;
export type AccountFetchObservation = z.infer<
  typeof accountFetchObservationSchema
>;
export type FetchResource = AccountFetchObservation["resource"];
export interface FetchAttempt {
  connection: Pick<BankConnection, "subject" | "connectionId">;
  accountRef: string;
  resource: FetchResource;
  attemptId: string;
}
export type FetchResult = { success: FetchSuccess } | { errorCode: string };

export interface ObservedIdentity {
  transaction_ref: string;
  evidence: string;
  supported: boolean;
}

/**
 * Persistence port. Every method is scoped by subject. Implementations return
 * copies, never live references to their own state.
 */
export interface Store {
  getConnection(subject: string): Promise<BankConnection | null>;
  /** Replaces any existing connection for the subject with a new connectionId. */
  saveConnection(input: SaveConnectionInput): Promise<void>;
  /**
   * Atomically deletes the subject's connection only if its sessionId still
   * equals expectedSessionId. Also drops that subject's fetch observations.
   */
  deleteConnection(
    subject: string,
    expectedSessionId: string,
  ): Promise<boolean>;
  /** No-op unless the connection is still the current one (subject + connectionId). */
  updateConsentExpiry(
    connection: BankConnection,
    expiresAt: string | null,
  ): Promise<void>;
  /** Returns false when attempt.connection is no longer the current connection. */
  beginAccountFetch(
    attempt: FetchAttempt,
    request: FetchRequest,
  ): Promise<boolean>;
  finishAccountFetch(attempt: FetchAttempt, result: FetchResult): Promise<void>;
  getAccountFetchObservations(
    connection: Pick<BankConnection, "subject" | "connectionId">,
  ): Promise<AccountFetchObservation[]>;
  listRules(subject: string): Promise<FinancialRule[]>;
  upsertRule(subject: string, rule: FinancialRule): Promise<void>;
  deleteRule(subject: string, id: string): Promise<boolean>;
  /** Raw stored overrides, including ones whose identity became ambiguous. */
  listOverrides(subject: string): Promise<TransactionOverride[]>;
  setOverride(subject: string, override: TransactionOverride): Promise<void>;
  deleteOverride(subject: string, transactionRef: string): Promise<boolean>;
  /**
   * Records identities, merging with stored ones per transaction_ref using
   * mergeObservedIdentity: support is lost permanently once any observation is
   * unsupported or its evidence differs from the first stored evidence.
   */
  observeIdentities(
    subject: string,
    identities: readonly ObservedIdentity[],
  ): Promise<void>;
  getIdentities(subject: string): Promise<ObservedIdentity[]>;
}

export function toIsoString(value: Date | string) {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}
