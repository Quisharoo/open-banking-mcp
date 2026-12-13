import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import packageJson from "../package.json" with { type: "json" };

/** The README's summary: the first paragraph after the title. */
function readmeSummary(): string {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const paragraphs = readme.split(/\n\s*\n/).map((p) => p.trim());
  const summary = paragraphs.find((p) => p.length > 0 && !p.startsWith("#"));
  assert.ok(summary, "README has a summary paragraph");
  return summary.replace(/\s+/g, " ");
}

test("package description is the README summary", () => {
  assert.equal(packageJson.description, readmeSummary());
});

test("package name is scoped, so it never resolves to the unrelated unscoped npm package", () => {
  assert.equal(packageJson.name, "@quisharoo/open-banking-mcp");
});
