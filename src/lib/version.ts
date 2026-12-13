import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The package version, read from package.json so it has one owner. */
export function packageVersion(): string {
  try {
    const url = new URL("../../package.json", import.meta.url);
    return (JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}
