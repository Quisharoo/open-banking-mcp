import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";
export const KEY_BYTES = 32;

/** Encrypts a session id as `v1.<iv>.<tag>.<ciphertext>` (base64url parts). */
export function encryptBankSessionId(sessionId: string, key: Buffer) {
  assertKey(key);
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(sessionId, "utf8"), cipher.final()]);

  return [
    VERSION,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    encrypted.toString("base64url"),
  ].join(".");
}

export function decryptBankSessionId(payload: string, key: Buffer) {
  assertKey(key);
  const [version, encodedIv, encodedTag, encodedCiphertext] = payload.split(".");

  if (version !== VERSION || !encodedIv || !encodedTag || !encodedCiphertext) {
    throw new Error("Stored bank connection has an unsupported encryption format.");
  }

  const decipher = createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(encodedIv, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(encodedTag, "base64url"));

  return Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function assertKey(key: Buffer) {
  if (key.length !== KEY_BYTES) {
    throw new Error("The bank connection encryption key must be a 32-byte key.");
  }
}
