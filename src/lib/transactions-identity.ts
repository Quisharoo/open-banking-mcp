import { enableBankingAccountDetailsSchema } from "./enable-banking/types.js";
import { createHmac } from "node:crypto";

export interface TransactionIdentity {
  ref: string | null;
  supported: boolean;
  reason: string | null;
  evidence: string | null;
}

/**
 * Opaque, stable classification reference. `refKey` is a 32-byte HMAC key
 * derived from the local store key (FileStore.referenceKey), so the same bank
 * identity maps to the same ref across reconnects.
 */
export function stableRef(
  subject: string,
  kind: "acc" | "txn",
  identity: string,
  refKey: Buffer,
) {
  if (refKey.length !== 32)
    throw new Error("A 32-byte reference key is required for stable classification references.");
  return `${kind}_${createHmac("sha256", refKey)
    .update(JSON.stringify(["classification-v1", subject, kind, identity]))
    .digest("base64url")}`;
}

export function bankAccountIdentity(
  provider: string,
  country: string,
  rawDetails: unknown,
) {
  const details = enableBankingAccountDetailsSchema.parse(rawDetails);
  return {
    details,
    stableIdentity: details.identification_hash
      ? JSON.stringify([
          provider,
          country,
          details.identification_hash,
          details.currency ?? null,
          details.cash_account_type ?? null,
        ])
      : undefined,
  };
}
