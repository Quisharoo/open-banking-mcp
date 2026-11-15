import type { EnableBankingAccountSnapshot } from "../enable-banking/types.js";
import {
  normalizeAccountTransactions,
  type ClassificationSnapshot,
} from "./classification.js";
import type { ObservedIdentity } from "../store/types.js";

export type ObserveIdentities = (
  subject: string,
  identities: ObservedIdentity[],
) => Promise<{ transaction_ref: string; ambiguous: boolean }[]>;

export async function observeAccountTransactionIdentities(
  accounts: EnableBankingAccountSnapshot[],
  snapshot: ClassificationSnapshot,
  observe: ObserveIdentities,
) {
  const identities = accounts
    .flatMap((account) => normalizeAccountTransactions(account, snapshot))
    .flatMap((row) =>
      row.transactionRef && row.identityEvidence
        ? [{
            transaction_ref: row.transactionRef,
            evidence: row.identityEvidence,
            supported: row.overrideSupported,
          }]
        : [],
    );
  const observed = await observe(snapshot.subject, identities);
  const unsupported = observed
    .filter((row) => row.ambiguous)
    .map((row) => row.transaction_ref);
  for (const account of accounts)
    account.unsupportedTransactionRefs = unsupported;
}
