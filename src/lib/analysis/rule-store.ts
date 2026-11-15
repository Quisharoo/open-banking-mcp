import {
  financialRuleSchema,
  type FinancialRule,
  transactionOverrideInputSchema,
  transactionOverrideSchema,
  type TransactionOverride,
  type ClassificationSnapshot,
} from "./classification.js";
import { TransactionInputError } from "../transactions.js";
import type { ObservedIdentity, Store } from "../store/types.js";

export type { ObservedIdentity } from "../store/types.js";

function byKey<T>(key: (value: T) => string) {
  return (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

export async function listFinancialRules(
  store: Store,
  subject: string,
): Promise<FinancialRule[]> {
  return (await store.listRules(subject))
    .map((rule) => financialRuleSchema.parse(rule))
    .sort(byKey((rule) => rule.id));
}
export async function getClassificationSnapshot(
  store: Store,
  subject: string,
  refKey: Buffer,
): Promise<ClassificationSnapshot> {
  const [rules, overrides] = await Promise.all([
    listFinancialRules(store, subject),
    listTransactionOverrides(store, subject),
  ]);
  return { subject, refKey, rules, overrides };
}
/** Overrides whose transaction identity is still supported and unambiguous. */
export async function listTransactionOverrides(
  store: Store,
  subject: string,
): Promise<TransactionOverride[]> {
  const [overrides, identities] = await Promise.all([
    store.listOverrides(subject),
    store.getIdentities(subject),
  ]);
  const supported = new Set(
    identities
      .filter((identity) => identity.supported)
      .map((identity) => identity.transaction_ref),
  );
  return overrides
    .map((override) => transactionOverrideSchema.parse(override))
    .filter((override) => supported.has(override.transaction_ref))
    .sort(byKey((override) => override.transaction_ref));
}
export async function upsertFinancialRule(
  store: Store,
  subject: string,
  raw: unknown,
) {
  const rule = financialRuleSchema.parse(raw);
  await store.upsertRule(subject, rule);
  return rule;
}
export async function deleteFinancialRule(
  store: Store,
  subject: string,
  id: string,
) {
  return store.deleteRule(subject, id);
}
export async function observeTransactionIdentities(
  store: Store,
  subject: string,
  identities: readonly ObservedIdentity[],
) {
  if (!identities.length) return [];
  const unique = new Map<string, ObservedIdentity>();
  for (const identity of identities) {
    const previous = unique.get(identity.transaction_ref);
    unique.set(identity.transaction_ref, {
      ...identity,
      supported:
        identity.supported &&
        (!previous ||
          (previous.supported && previous.evidence === identity.evidence)),
    });
  }
  await store.observeIdentities(subject, [...unique.values()]);
  const stored = new Map(
    (await store.getIdentities(subject)).map((identity) => [
      identity.transaction_ref,
      identity,
    ]),
  );
  return [...unique.keys()].map((transaction_ref) => ({
    transaction_ref,
    ambiguous: !stored.get(transaction_ref)?.supported,
  }));
}
export async function setTransactionOverride(
  store: Store,
  subject: string,
  raw: unknown,
) {
  const override = transactionOverrideInputSchema.parse(raw);
  if ("labels" in override) {
    await store.deleteOverride(subject, override.transaction_ref);
    return null;
  }
  const identity = (await store.getIdentities(subject)).find(
    (row) => row.transaction_ref === override.transaction_ref,
  );
  if (!identity?.supported)
    throw new TransactionInputError(
      "Override refused. Refresh the transaction and use a supported, unambiguous transaction_ref.",
    );
  await store.setOverride(subject, override);
  return override;
}
