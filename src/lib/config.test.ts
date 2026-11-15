import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { loadConfig } from "./config.js";

const PEM = "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----\n";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "obmcp-config-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeConfig(value: unknown): void {
  writeFileSync(join(dir, "config.json"), typeof value === "string" ? value : JSON.stringify(value));
}

test("env beats file", () => {
  writeFile("key.pem", PEM);
  writeConfig({ applicationId: "file-app", privateKeyPath: "key.pem", country: "FR", bankName: "FileBank" });
  const config = loadConfig({
    OBMCP_HOME: dir,
    ENABLE_BANKING_APPLICATION_ID: "env-app",
    ENABLE_BANKING_PRIVATE_KEY_PEM: PEM.replace("synthetic", "envkey"),
    OBMCP_COUNTRY: "DE",
    OBMCP_BANK: "EnvBank",
  });
  assert.ok(!("code" in config));
  assert.equal(config.applicationId, "env-app");
  assert.match(config.privateKeyPem, /envkey/);
  assert.equal(config.country, "DE");
  assert.equal(config.bankName, "EnvBank");
});

test("file supplies values, relative privateKeyPath resolves against config dir, defaults apply", () => {
  writeFile("key.pem", PEM);
  writeConfig({ applicationId: "file-app", privateKeyPath: "key.pem" });
  const config = loadConfig({ OBMCP_HOME: dir });
  assert.ok(!("code" in config));
  assert.equal(config.applicationId, "file-app");
  assert.equal(config.privateKeyPem, PEM);
  assert.equal(config.country, "IE");
  assert.equal(config.bankName, "Revolut");
  assert.equal(config.redirectUrl, "https://localhost/obmcp-callback");
});

test("redirectUrl comes from file", () => {
  writeFile("key.pem", PEM);
  writeConfig({ applicationId: "a", privateKeyPath: "key.pem", redirectUrl: "https://localhost/x" });
  const config = loadConfig({ OBMCP_HOME: dir });
  assert.ok(!("code" in config));
  assert.equal(config.redirectUrl, "https://localhost/x");
});

test("missing application id", () => {
  writeFile("key.pem", PEM);
  writeConfig({ privateKeyPath: "key.pem" });
  const result = loadConfig({ OBMCP_HOME: dir });
  assert.ok("code" in result);
  assert.equal(result.code, "not_configured");
  assert.deepEqual(result.missing, ["applicationId"]);
  assert.match(result.fix, /applicationId/);
  assert.ok(result.fix.includes(join(dir, "config.json")));
});

test("nothing configured lists both keys", () => {
  const result = loadConfig({ OBMCP_HOME: dir });
  assert.ok("code" in result);
  assert.deepEqual(result.missing, ["applicationId", "privateKey"]);
});

test("privateKeyPath pointing at a missing file", () => {
  writeConfig({ applicationId: "a", privateKeyPath: "nope.pem" });
  const result = loadConfig({ OBMCP_HOME: dir });
  assert.ok("code" in result);
  assert.equal(result.code, "not_configured");
  assert.deepEqual(result.missing, ["privateKey"]);
  assert.equal(
    result.fix,
    `Make ${join(dir, "nope.pem")} readable (it must hold the PEM private key) or fix privateKeyPath in ${join(dir, "config.json")}.`,
  );
});

test("unreadable ENABLE_BANKING_PRIVATE_KEY_PATH names the resolved path and the env var", () => {
  writeConfig({ applicationId: "a" });
  const result = loadConfig({ OBMCP_HOME: dir, ENABLE_BANKING_PRIVATE_KEY_PATH: "sub/missing.pem" });
  assert.ok("code" in result);
  assert.equal(
    result.fix,
    `Make ${join(dir, "sub/missing.pem")} readable (it must hold the PEM private key) or fix ENABLE_BANKING_PRIVATE_KEY_PATH.`,
  );
});

test("an unset privateKeyPath still asks for it to be set", () => {
  writeConfig({ applicationId: "a" });
  const result = loadConfig({ OBMCP_HOME: dir });
  assert.ok("code" in result);
  assert.match(result.fix, /^Set privateKeyPath in .*config\.json \(or ENABLE_BANKING_PRIVATE_KEY_PATH\)\.$/);
});

test("invalid JSON returns config_invalid without leaking content", () => {
  writeConfig("{ not json PRIVATE-MARKER");
  const result = loadConfig({ OBMCP_HOME: dir });
  assert.ok("code" in result);
  assert.equal(result.code, "config_invalid");
  assert.ok(!JSON.stringify(result).includes("PRIVATE-MARKER"));
  assert.ok(result.fix.includes(join(dir, "config.json")));
});

test("private key content never appears in errors", () => {
  writeConfig({ privateKeyPath: "key.pem" });
  writeFile("key.pem", PEM);
  const result = loadConfig({ OBMCP_HOME: dir });
  assert.ok("code" in result);
  assert.ok(!JSON.stringify(result).includes("synthetic"));
});

function writeFile(name: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content);
}
