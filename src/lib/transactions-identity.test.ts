import assert from "node:assert/strict";
import test from "node:test";

import { stableRef } from "./transactions-identity.js";

test("stableRef is deterministic per key and changes with a different key", () => {
  const key = Buffer.alloc(32, 1);
  const first = stableRef("local", "txn", "identity", key);
  assert.match(first, /^txn_[A-Za-z0-9_-]{43}$/);
  assert.equal(stableRef("local", "txn", "identity", Buffer.alloc(32, 1)), first);
  assert.notEqual(stableRef("local", "txn", "identity", Buffer.alloc(32, 2)), first);
  assert.notEqual(stableRef("other", "txn", "identity", key), first);
});

test("stableRef rejects a key that is not 32 bytes", () => {
  assert.throws(() => stableRef("local", "acc", "identity", Buffer.alloc(16)));
});
