// Fails if any tracked or untracked (non-ignored) file contains a
// maintainer-specific string. The strings themselves are never committed:
// they come from OBMCP_PRIVATE_PATTERNS (comma-separated) or an untracked,
// gitignored `.private-patterns` file (one per line, `#` starts a comment).
// With no patterns it warns and exits 0, unless `--require` is passed.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PATTERNS_FILE = ".private-patterns";

function loadPatterns(): string[] {
  const fromEnv = process.env.OBMCP_PRIVATE_PATTERNS?.split(",") ?? [];
  let fromFile: string[] = [];
  try {
    fromFile = readFileSync(PATTERNS_FILE, "utf8").split("\n");
  } catch {
    // No local patterns file.
  }
  const all = [...fromEnv, ...fromFile.filter((line) => !line.trim().startsWith("#"))];
  return [...new Set(all.map((p) => p.trim()).filter(Boolean))];
}

const patterns = loadPatterns();
if (patterns.length === 0) {
  console.error(
    `check-private: no patterns configured (set OBMCP_PRIVATE_PATTERNS or create ${PATTERNS_FILE}).`,
  );
  process.exit(process.argv.includes("--require") ? 1 : 0);
}

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
  encoding: "utf8",
})
  .split("\n")
  .filter((file) => file && file !== PATTERNS_FILE);

const hits: string[] = [];
for (const file of files) {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  text.split("\n").forEach((line, index) => {
    const lower = line.toLowerCase();
    // Report the pattern's index, not the pattern, so CI logs never echo it.
    patterns.forEach((pattern, n) => {
      if (lower.includes(pattern.toLowerCase())) hits.push(`${file}:${index + 1}: pattern #${n + 1}`);
    });
  });
}

if (hits.length) {
  console.error(`check-private: maintainer-specific strings found:\n${hits.join("\n")}`);
  process.exit(1);
}
console.log(`check-private: ${files.length} files clean against ${patterns.length} patterns`);
