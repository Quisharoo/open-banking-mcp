import assert from "node:assert/strict";
import test from "node:test";

import { internalErrorLine } from "./cli.js";

test("an unexpected failure becomes one internal_error JSON line with a fix", () => {
  const line = internalErrorLine(new Error("boom"));
  assert.ok(line.endsWith("\n"));
  assert.deepEqual(JSON.parse(line), { code: "internal_error", message: "boom", fix: "obmcp doctor" });
  assert.equal(JSON.parse(internalErrorLine("plain")).message, "plain");
});
