import type {
  AccountFetchObservation,
  FetchResource,
  FetchSuccess,
  ObservedIdentity,
} from "./types.js";

/** Merges a new identity observation into the stored one. Evidence is fixed at first sight. */
export function mergeObservedIdentity(
  previous: ObservedIdentity | undefined,
  next: ObservedIdentity,
): ObservedIdentity {
  if (!previous) return { ...next };
  return {
    transaction_ref: previous.transaction_ref,
    evidence: previous.evidence,
    supported:
      previous.supported &&
      next.supported &&
      previous.evidence === next.evidence,
  };
}

/** Whether a new success covers at least as much as the stored broad_success. */
export function isBroaderSuccess(
  resource: FetchResource,
  previous: FetchSuccess | null | undefined,
  next: FetchSuccess,
): boolean {
  if (!previous) return true;
  if (Date.parse(next.completed_at) < Date.parse(previous.completed_at))
    return false;
  if (resource === "balances") return true;
  if (
    next.date_from === null ||
    next.date_to === null ||
    previous.date_from === null ||
    previous.date_to === null
  )
    return false;
  return (
    next.date_to >= previous.date_to &&
    daySpan(next.date_from, next.date_to) >=
      daySpan(previous.date_from, previous.date_to) &&
    (next.status === "all" || next.status === previous.status)
  );
}

function daySpan(from: string, to: string) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

export interface StoredFetch {
  connectionId: string;
  attemptId: string;
  observation: AccountFetchObservation;
}

export function fetchKey(accountRef: string, resource: FetchResource) {
  return JSON.stringify([accountRef, resource]);
}

/** Orders observations by account_ref, then resource (the original SQL ORDER BY). */
export function compareObservations(
  a: AccountFetchObservation,
  b: AccountFetchObservation,
) {
  return (
    compareText(a.account_ref, b.account_ref) ||
    compareText(a.resource, b.resource)
  );
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
