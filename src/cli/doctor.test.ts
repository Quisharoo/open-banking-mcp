import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { connectCommand } from "./connect.js";
import { doctorCommand, runDoctor } from "./doctor.js";
import type { DoctorDeps } from "./doctor.js";
import { CONSENT_EXPIRING_DAYS } from "../lib/banking/reader.js";
import { EnableBankingError } from "../lib/enable-banking/client.js";
import { MemoryStore } from "../lib/store/memory.js";
import { FileStore } from "../lib/store/file.js";

const NOW = new Date("2026-03-01T00:00:00.000Z");
const SESSION_ID = "sess-secret-123";
const roots: string[] = [];
after(async () => Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))));

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "obmcp-doctor-"));
  roots.push(dir);
  await chmod(dir, 0o700);
  return dir;
}

function deps(dir: string, over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    env: {
      OBMCP_HOME: dir,
      ENABLE_BANKING_APPLICATION_ID: "synthetic-app",
      ENABLE_BANKING_PRIVATE_KEY_PATH: undefined,
    },
    now: () => NOW,
    loadConfig: () => ({
      applicationId: "synthetic-app",
      privateKeyPem: "synthetic-pem",
      country: "IE",
      bankName: "Synthetic",
      redirectUrl: "https://localhost/obmcp-callback",
    }),
    bank: () => ({ getSession: async () => ({}) as never }),
    ...over,
  };
}

async function connect(dir: string, consentExpiresAt: string | null) {
  const store = await FileStore.open(dir, { createKey: true });
  await store.saveConnection({
    consentExpiresAt,
    country: "IE",
    provider: "Synthetic",
    sessionId: SESSION_ID,
    subject: "local",
  });
}

const byName = (r: Awaited<ReturnType<typeof runDoctor>>, n: string) =>
  r.checks.find((c) => c.name === n)!;

test("configured and connected is ok", async () => {
  const dir = await home();
  await connect(dir, "2026-09-01T00:00:00.000Z");
  const report = await runDoctor(deps(dir));
  assert.equal(report.ok, true);
  assert.deepEqual(report.checks.map((c) => c.name), ["config", "key", "store", "permissions", "connection", "consent", "bank_reachable"]);
  assert.ok(report.checks.every((c) => c.ok));
  assert.equal(report.consent_expires_at, "2026-09-01T00:00:00.000Z");
  assert.equal(report.config_dir, dir);
  assert.match(report.version, /^\d+\.\d+\.\d+/);
});

test("no config fails config with a fix naming missing keys", async () => {
  const dir = await home();
  await connect(dir, "2026-09-01T00:00:00.000Z");
  const report = await runDoctor(
    deps(dir, {
      loadConfig: () => ({ code: "not_configured", missing: ["applicationId", "privateKey"], fix: "Set applicationId and privateKeyPath in config.json." }),
    }),
  );
  const c = byName(report, "config");
  assert.equal(c.ok, false);
  assert.equal(c.code, "not_configured");
  assert.match(c.fix!, /applicationId/);
  assert.match(c.message!, /applicationId, privateKey/);
  assert.equal(byName(report, "bank_reachable").code, "skipped");
  assert.equal(report.ok, false);
});

test("fresh install: key/store ok, connection not_connected", async () => {
  const dir = await home();
  const report = await runDoctor(deps(dir));
  assert.equal(byName(report, "key").ok, true);
  assert.equal(byName(report, "store").ok, true);
  const conn = byName(report, "connection");
  assert.equal(conn.code, "not_connected");
  assert.equal(conn.fix, "obmcp connect");
  assert.equal(byName(report, "consent").code, "skipped");
  assert.equal(byName(report, "bank_reachable").code, "skipped");
  assert.equal(report.consent_expires_at, null);
  assert.deepEqual(await readdir(dir), []);
});

test("key_missing surfaces on key check and never deletes", async () => {
  const dir = await home();
  await connect(dir, "2026-09-01T00:00:00.000Z");
  await rm(join(dir, "key"));
  const report = await runDoctor(deps(dir));
  const key = byName(report, "key");
  assert.equal(key.code, "key_missing");
  assert.match(key.fix!, /Restore the key file to .*key; if it is lost, move store\.json aside and run `obmcp connect` \(labels and rules will be lost\)\./);
  assert.equal(byName(report, "store").code, "skipped");
  assert.equal(byName(report, "connection").code, "skipped");
  assert.deepEqual((await readdir(dir)).sort(), ["store.json"]);
});

test("key_invalid, key_mismatch and store_corrupt map to checks", async () => {
  let dir = await home();
  await connect(dir, null);
  await writeFile(join(dir, "key"), "short\n", { mode: 0o600 });
  assert.equal(byName(await runDoctor(deps(dir)), "key").code, "key_invalid");

  dir = await home();
  await connect(dir, null);
  const other = await home();
  await FileStore.open(other, { createKey: true });
  await writeFile(join(dir, "key"), await (await import("node:fs/promises")).readFile(join(other, "key")), { mode: 0o600 });
  const mismatch = byName(await runDoctor(deps(dir)), "store");
  assert.equal(mismatch.code, "key_mismatch");
  assert.match(mismatch.fix!, /matching key/);

  dir = await home();
  await connect(dir, null);
  await writeFile(join(dir, "store.json"), "{not json", { mode: 0o600 });
  const corrupt = byName(await runDoctor(deps(dir)), "store");
  assert.equal(corrupt.code, "store_corrupt");
  assert.match(corrupt.fix!, /backup or move it aside|from backup/);
});

test("insecure permissions fail their own check and never skip the connection checks", async () => {
  const dir = await home();
  await connect(dir, "2026-09-01T00:00:00.000Z");
  await chmod(join(dir, "store.json"), 0o644);
  const report = await runDoctor(deps(dir));
  const perms = byName(report, "permissions");
  assert.equal(perms.ok, false);
  assert.equal(perms.code, "insecure_permissions");
  assert.equal(perms.fix, `chmod 700 '${dir}' && chmod 600 '${dir}/key' '${dir}/store.json'`);
  assert.equal(byName(report, "store").ok, true);
  for (const name of ["connection", "consent", "bank_reachable"]) assert.equal(byName(report, name).ok, true, name);
  assert.equal(report.ok, false);

  const dir2 = await home();
  await connect(dir2, null);
  await chmod(dir2, 0o755);
  assert.equal(byName(await runDoctor(deps(dir2)), "permissions").code, "insecure_permissions");
});

test("the chmod fix is shell-quoted and works on paths with spaces and quotes", async () => {
  const root = await home();
  const dir = join(root, "it's a dir; echo pwned");
  await mkdir(dir);
  await connect(dir, "2026-09-01T00:00:00.000Z");
  await chmod(dir, 0o755);
  await chmod(join(dir, "key"), 0o644);
  const fix = byName(await runDoctor(deps(dir)), "permissions").fix!;
  assert.equal(
    fix,
    `chmod 700 '${root}/it'\\''s a dir; echo pwned' && chmod 600 '${root}/it'\\''s a dir; echo pwned/key' '${root}/it'\\''s a dir; echo pwned/store.json'`,
  );
  assert.equal(execFileSync("sh", ["-c", fix], { encoding: "utf8" }), "");
  assert.equal(byName(await runDoctor(deps(dir)), "permissions").ok, true);
});

test("permissions covers pending-connect.json; doctor otherwise ignores it", async () => {
  const dir = await home();
  await writeFile(join(dir, "pending-connect.json"), "{}", { mode: 0o644 });
  await chmod(join(dir, "pending-connect.json"), 0o644);
  const report = await runDoctor(deps(dir));
  assert.equal(byName(report, "key").ok, true);
  assert.equal(byName(report, "store").ok, true);
  assert.equal(byName(report, "connection").code, "not_connected");
  const perms = byName(report, "permissions");
  assert.equal(perms.code, "insecure_permissions");
  assert.match(perms.fix!, /chmod 600 '.*pending-connect\.json'$/);
});

test("a dir made 0755 before connect passes doctor after connect --start/--finish", async () => {
  const dir = join(await home(), "config");
  await mkdir(dir);
  await chmod(dir, 0o755); // explicit, so the test holds under any umask
  const io = { out: () => undefined, err: () => undefined };
  const base = {
    ...io,
    env: { OBMCP_HOME: dir },
    open: async () => undefined,
    readLine: async () => "",
    isTTY: false,
    loadConfig: deps(dir).loadConfig,
    now: () => NOW,
    createState: () => "st",
    client: {
      findAspsps: async () => [{ name: "Synthetic", country: "IE" }],
      startAuthorization: async () => ({ url: "https://bank.example/auth" }),
      createSession: async () => ({ session_id: SESSION_ID, accounts: [], access: { valid_until: "2026-09-01T00:00:00Z" } }),
      deleteSession: async () => undefined,
    },
  };
  assert.equal(await connectCommand(["--start", "--json"], base), 0);
  assert.equal(await connectCommand(["--finish", "https://localhost/cb?code=c&state=st", "--json"], base), 0);
  const report = await runDoctor(deps(dir));
  assert.ok(!report.checks.some((c) => c.code === "insecure_permissions"));
  assert.equal(byName(report, "permissions").ok, true);
  assert.equal(report.ok, true);
});

test("a store read failure is a store_failed connection check and doctor still reports", async () => {
  const dir = await home();
  await connect(dir, "2026-09-01T00:00:00.000Z");
  const broken = new MemoryStore();
  broken.getConnection = async () => {
    throw new Error(`EACCES ${SESSION_ID}`);
  };
  let out = "";
  const code = await doctorCommand({ ...deps(dir, { openStore: async () => broken }), out: (t) => (out += t) });
  assert.equal(code, 1);
  const report = JSON.parse(out);
  const conn = report.checks.find((c: { name: string }) => c.name === "connection");
  assert.equal(conn.code, "store_failed");
  assert.match(conn.fix, /store\.json/);
  assert.equal(report.checks.find((c: { name: string }) => c.name === "consent").code, "skipped");
  assert.ok(!out.includes(SESSION_ID));
});

test("AGENTS.md states the consent-expiring threshold", async () => {
  const agents = await readFile(new URL("../../AGENTS.md", import.meta.url), "utf8");
  assert.match(agents, new RegExp(`within ${CONSENT_EXPIRING_DAYS} days`));
});

test("consent expired fails; expiring within 14 days is ok with expiring_soon", async () => {
  let dir = await home();
  await connect(dir, "2026-02-28T00:00:00.000Z");
  const expired = byName(await runDoctor(deps(dir)), "consent");
  assert.equal(expired.ok, false);
  assert.equal(expired.code, "consent_expired");
  assert.equal(expired.fix, "obmcp connect");

  dir = await home();
  await connect(dir, "2026-03-10T00:00:00.000Z");
  const report = await runDoctor(deps(dir));
  const soon = byName(report, "consent");
  assert.equal(soon.ok, true);
  assert.equal(soon.code, "expiring_soon");
  assert.equal(soon.fix, "obmcp connect");
  assert.equal(report.ok, true);
});

test("bank_reachable calls getSession once and maps failures without leaking the session id", async () => {
  const dir = await home();
  await connect(dir, "2026-09-01T00:00:00.000Z");
  const calls: string[] = [];
  const ok = await runDoctor(deps(dir, { bank: () => ({ getSession: async (id: string) => { calls.push(id); return {} as never; } }) }));
  assert.equal(byName(ok, "bank_reachable").ok, true);
  assert.deepEqual(calls, [SESSION_ID]);

  const expired = await runDoctor(
    deps(dir, { bank: () => ({ getSession: async () => { throw new EnableBankingError(`boom ${SESSION_ID}`, 401, { error: "EXPIRED_SESSION" }); } }) }),
  );
  const b = byName(expired, "bank_reachable");
  assert.equal(b.code, "consent_expired");
  assert.equal(b.fix, "obmcp connect");

  const down = await runDoctor(deps(dir, { bank: () => ({ getSession: async () => { throw new Error(`net ${SESSION_ID}`); } }) }));
  assert.equal(byName(down, "bank_reachable").code, "bank_unavailable");
  assert.ok(!JSON.stringify(down).includes(SESSION_ID));
});

test("doctor never mutates the config dir", async () => {
  const dir = await home();
  await connect(dir, "2026-09-01T00:00:00.000Z");
  const snapshot = async () =>
    Promise.all(
      (await readdir(dir)).sort().map(async (n) => [n, (await stat(join(dir, n))).mtimeMs] as const),
    );
  const before = await snapshot();
  await runDoctor(deps(dir));
  assert.deepEqual(await snapshot(), before);
});

test("doctorCommand prints JSON and returns the exit code", async () => {
  const dir = await home();
  await connect(dir, "2026-09-01T00:00:00.000Z");
  let out = "";
  assert.equal(await doctorCommand({ ...deps(dir), out: (t) => (out += t) }), 0);
  assert.equal(JSON.parse(out).ok, true);

  const empty = await home();
  out = "";
  assert.equal(await doctorCommand({ ...deps(empty), out: (t) => (out += t) }), 1);
  assert.equal(JSON.parse(out).ok, false);
});
