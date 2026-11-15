import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { configDir, configPath, keyPath, storePath } from "./paths.js";

const NAMES = ["OBMCP_HOME", "XDG_CONFIG_HOME"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  for (const name of NAMES) delete process.env[name];
});
afterEach(() => {
  for (const name of NAMES)
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
});

test("defaults to ~/.config/open-banking-mcp", () => {
  assert.equal(configDir(), join(homedir(), ".config", "open-banking-mcp"));
});

test("uses an absolute XDG_CONFIG_HOME", () => {
  process.env.XDG_CONFIG_HOME = "/synthetic/xdg";
  assert.equal(configDir(), "/synthetic/xdg/open-banking-mcp");
});

test("ignores a relative XDG_CONFIG_HOME", () => {
  process.env.XDG_CONFIG_HOME = "relative/xdg";
  assert.equal(configDir(), join(homedir(), ".config", "open-banking-mcp"));
});

test("OBMCP_HOME overrides XDG_CONFIG_HOME and is used as the dir itself", () => {
  process.env.XDG_CONFIG_HOME = "/synthetic/xdg";
  process.env.OBMCP_HOME = "/synthetic/obmcp";
  assert.equal(configDir(), "/synthetic/obmcp");
});

test("file paths live in the config dir", () => {
  process.env.OBMCP_HOME = "/synthetic/obmcp";
  assert.equal(storePath(), "/synthetic/obmcp/store.json");
  assert.equal(keyPath(), "/synthetic/obmcp/key");
  assert.equal(configPath(), "/synthetic/obmcp/config.json");
});
