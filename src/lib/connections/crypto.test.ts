import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { decryptBankSessionId, encryptBankSessionId } from "./crypto.js";

test("encrypts and decrypts an Enable Banking session ID", () => {
  const key = randomBytes(32);
  const encrypted = encryptBankSessionId("session-private-123", key);

  assert.notEqual(encrypted, "session-private-123");
  assert.equal(encrypted.includes("session-private-123"), false);
  assert.equal(decryptBankSessionId(encrypted, key), "session-private-123");
});

test("rejects tampered ciphertext", () => {
  const key = randomBytes(32);
  const encrypted = encryptBankSessionId("session-private-123", key);
  assert.throws(() => decryptBankSessionId(`${encrypted}x`, key));
});

test("rejects decryption with a different key", () => {
  const encrypted = encryptBankSessionId("session-private-123", randomBytes(32));
  assert.throws(() => decryptBankSessionId(encrypted, randomBytes(32)));
});

test("requires a 32-byte encryption key", () => {
  const short = Buffer.from("too-short");
  assert.throws(() => encryptBankSessionId("session-private-123", short), /32-byte key/);
  assert.throws(() => decryptBankSessionId("v1.a.b.c", short), /32-byte key/);
});
