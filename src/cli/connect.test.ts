import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { connectCommand, parseRedirect, PENDING_TTL_MS, runConnect, storeErrorResult } from "./connect.js";
import type { ConnectCliDeps, ConnectClient, ConnectOptions } from "./connect.js";
import type { Config } from "../lib/config.js";
import { MemoryStore } from "../lib/store/memory.js";
import { StoreError } from "../lib/store/file.js";
import type { Store } from "../lib/store/types.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");
const STATE = "state-123";

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    applicationId: "app",
    privateKeyPem: "pem",
    country: "IE",
    bankName: "Testbank",
    redirectUrl: "https://localhost/obmcp-callback",
    ...overrides,
  };
}

function fakeClient(opts: { maxValidity?: number; aspsps?: boolean } = {}) {
  const calls = {
    start: [] as Array<{ state: string; validUntil?: string; redirectUrl: string }>,
    created: [] as string[],
    deleted: [] as string[],
  };
  const client: ConnectClient = {
    async findAspsps() {
      return opts.aspsps === false
        ? []
        : [{ name: "Testbank", country: "IE", maximum_consent_validity: opts.maxValidity }];
    },
    async startAuthorization(input) {
      calls.start.push(input);
      return { url: "https://bank.example/auth" };
    },
    async createSession(code) {
      calls.created.push(code);
      return { session_id: "new-session", accounts: [], access: { valid_until: "2026-06-01T00:00:00Z" } };
    },
    async deleteSession(id) {
      calls.deleted.push(id);
    },
  };
  return { client, calls };
}

function opts(over: Partial<ConnectOptions>): ConnectOptions {
  return {
    mode: "paste",
    open: async () => undefined,
    readLine: async () => "",
    store: new MemoryStore(),
    config: baseConfig(),
    now: () => NOW,
    createState: () => STATE,
    ...over,
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

test("paste mode: full redirected URL saves a local connection", async () => {
  const { client, calls } = fakeClient();
  const store = new MemoryStore();
  const result = await runConnect(
    opts({
      client,
      store,
      readLine: async () => `https://localhost/obmcp-callback?code=abc&state=${STATE}`,
    }),
  );
  assert.deepEqual(result, { connected: true, consent_expires_at: "2026-06-01T00:00:00.000Z" });
  assert.deepEqual(calls.created, ["abc"]);
  const saved = await store.getConnection("local");
  assert.equal(saved?.sessionId, "new-session");
  assert.equal(saved?.provider, "Testbank");
  assert.equal(saved?.country, "IE");
});

test("paste mode accepts a bare query string", async () => {
  const { client } = fakeClient();
  const result = await runConnect(opts({ client, readLine: async () => `?code=abc&state=${STATE}` }));
  assert.equal(result.connected, true);
});

test("paste mode without a code is missing_code", async () => {
  const { client, calls } = fakeClient();
  const store = new MemoryStore();
  const result = await runConnect(
    opts({ client, store, readLine: async () => `https://localhost/obmcp-callback?state=${STATE}` }),
  );
  assert.equal(result.connected === false && result.code, "missing_code");
  assert.deepEqual(calls.created, []);
});

test("state mismatch saves nothing", async () => {
  const { client, calls } = fakeClient();
  const store = new MemoryStore();
  const result = await runConnect(opts({ client, store, readLine: async () => "?code=abc&state=other" }));
  assert.equal(result.connected === false && result.code, "state_mismatch");
  assert.equal(await store.getConnection("local"), null);
  assert.deepEqual(calls.created, []);
});

test("listen mode: GET to the callback with matching state saves the connection", async () => {
  const port = await freePort();
  const redirectUrl = `http://127.0.0.1:${port}/obmcp-callback`;
  const { client } = fakeClient();
  const store = new MemoryStore();
  const result = await runConnect(
    opts({
      mode: "listen",
      client,
      store,
      config: baseConfig({ redirectUrl }),
      open: async () => {
        const res = await fetch(`${redirectUrl}?code=abc&state=${STATE}`);
        assert.equal(res.status, 200);
      },
    }),
  );
  assert.equal(result.connected, true);
  assert.equal((await store.getConnection("local"))?.subject, "local");
});

test("listen mode: state mismatch is rejected", async () => {
  const port = await freePort();
  const redirectUrl = `http://127.0.0.1:${port}/obmcp-callback`;
  const { client } = fakeClient();
  const store = new MemoryStore();
  const result = await runConnect(
    opts({
      mode: "listen",
      client,
      store,
      config: baseConfig({ redirectUrl }),
      open: async () => {
        await fetch(`${redirectUrl}?code=abc&state=wrong`);
      },
    }),
  );
  assert.equal(result.connected === false && result.code, "state_mismatch");
  assert.equal(await store.getConnection("local"), null);
});

test("listen mode times out", async () => {
  const port = await freePort();
  const { client } = fakeClient();
  const result = await runConnect(
    opts({
      mode: "listen",
      client,
      timeoutMs: 50,
      config: baseConfig({ redirectUrl: `http://127.0.0.1:${port}/obmcp-callback` }),
    }),
  );
  assert.equal(result.connected === false && result.code, "timeout");
});

test("validUntil is clamped to the ASPSP maximum, defaulting to 180 days", async () => {
  const day = 86400000;
  const a = fakeClient({ maxValidity: 7776000 });
  await runConnect(opts({ client: a.client, readLine: async () => `?code=c&state=${STATE}` }));
  assert.equal(a.calls.start[0]?.validUntil, new Date(NOW.getTime() + 90 * day).toISOString());
  const b = fakeClient();
  await runConnect(opts({ client: b.client, readLine: async () => `?code=c&state=${STATE}` }));
  assert.equal(b.calls.start[0]?.validUntil, new Date(NOW.getTime() + 180 * day).toISOString());
  const c = fakeClient({ maxValidity: 999999999 });
  await runConnect(opts({ client: c.client, readLine: async () => `?code=c&state=${STATE}` }));
  assert.equal(c.calls.start[0]?.validUntil, new Date(NOW.getTime() + 180 * day).toISOString());
});

test("saveConnection failure deletes the new session and reports the store code", async () => {
  const { client, calls } = fakeClient();
  const store = new MemoryStore();
  store.saveConnection = async () => {
    throw new StoreError("store_corrupt", "boom");
  };
  const result = await runConnect(opts({ client, store, readLine: async () => `?code=c&state=${STATE}` }));
  assert.deepEqual(calls.deleted, ["new-session"]);
  assert.equal(result.connected === false && result.code, "store_corrupt");
});

test("an existing session is deleted after the new connection saves; delete errors are ignored", async () => {
  const { client, calls } = fakeClient();
  client.deleteSession = async (id) => {
    calls.deleted.push(id);
    throw new Error("gone");
  };
  const store = new MemoryStore();
  await store.saveConnection({ country: "IE", provider: "Testbank", sessionId: "old-session", subject: "local" });
  const logs: string[] = [];
  const result = await runConnect(
    opts({ client, store, log: (m) => logs.push(m), readLine: async () => `?code=c&state=${STATE}` }),
  );
  assert.equal(result.connected, true);
  assert.deepEqual(calls.deleted, ["old-session"]);
  assert.equal((await store.getConnection("local"))?.sessionId, "new-session");
  assert.ok(logs.some((l) => l.includes("previous bank session")));
});

test("unknown bank is bank_not_found", async () => {
  const { client } = fakeClient({ aspsps: false });
  const result = await runConnect(opts({ client }));
  assert.equal(result.connected === false && result.code, "bank_not_found");
});

test("createSession failure is session_failed with only the safe message", async () => {
  const { client } = fakeClient();
  client.createSession = async () => {
    throw new Error("secret detail");
  };
  const result = await runConnect(opts({ client, readLine: async () => `?code=c&state=${STATE}` }));
  assert.equal(result.connected === false && result.code, "session_failed");
  assert.ok(!JSON.stringify(result).includes("secret detail"));
});

test("open failure prints the URL to the log and continues", async () => {
  const { client } = fakeClient();
  const logs: string[] = [];
  const result = await runConnect(
    opts({
      client,
      log: (m) => logs.push(m),
      open: async () => {
        throw new Error("no browser");
      },
      readLine: async () => `?code=c&state=${STATE}`,
    }),
  );
  assert.equal(result.connected, true);
  assert.ok(logs.some((l) => l.includes("https://bank.example/auth")));
});

test("parseRedirect handles URL, fragment, and bare query", () => {
  assert.deepEqual(parseRedirect("https://x/y?code=a&state=b#frag"), { code: "a", state: "b", error: null });
  assert.equal(parseRedirect("https://x/y").code, null);
  assert.equal(parseRedirect("code=a&state=b").code, "a");
});

test("connectCommand --json writes only the result JSON to stdout; config errors fail", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const { client } = fakeClient();
  const store: Store = new MemoryStore();
  const code = await connectCommand(["--json"], {
    env: {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    open: async () => undefined,
    readLine: async () => `?code=c&state=${STATE}`,
    isTTY: true,
    loadConfig: () => baseConfig(),
    openStore: async () => store,
    client,
    now: () => NOW,
    createState: () => STATE,
  });
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  assert.equal(JSON.parse(out[0] ?? "").connected, true);
  assert.ok(err.join("").includes("https://bank.example/auth"));

  const out2: string[] = [];
  const code2 = await connectCommand(["--json"], {
    env: {},
    out: (t) => out2.push(t),
    err: () => undefined,
    open: async () => undefined,
    readLine: async () => "",
    loadConfig: () => ({ code: "not_configured", missing: ["applicationId"], fix: "Set it." }),
  });
  assert.equal(code2, 1);
  const parsed = JSON.parse(out2[0] ?? "");
  assert.equal(parsed.code, "not_configured");
  assert.equal(parsed.fix, "Set it.");
});

test("store error fixes never suggest deleting data", () => {
  for (const code of ["key_missing", "key_invalid", "key_mismatch", "store_corrupt"] as const) {
    const result = storeErrorResult(new StoreError(code, "synthetic"));
    assert.equal(result.code, code);
    assert.doesNotMatch(result.fix, /\b(rm|remove|delete|start fresh)\b/i);
    assert.match(result.fix, /obmcp doctor/);
  }
  assert.equal(storeErrorResult(new StoreError("key_missing", "synthetic")).fix, "Restore the key file or run `obmcp doctor`.");
});

test("listen mode binds the redirect hostname, so http://localhost: redirects work", async () => {
  const port = await freePort();
  const redirectUrl = `http://localhost:${port}/obmcp-callback`;
  const { client } = fakeClient();
  const store = new MemoryStore();
  const result = await runConnect(
    opts({
      mode: "listen",
      client,
      store,
      config: baseConfig({ redirectUrl }),
      open: async () => {
        const res = await fetch(`${redirectUrl}?code=abc&state=${STATE}`);
        assert.equal(res.status, 200);
      },
    }),
  );
  assert.equal(result.connected, true);
});

// ---- two-step agent flow ----

const roots: string[] = [];
after(async () => Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))));

async function tempHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "obmcp-connect-"));
  roots.push(root);
  return join(root, "config"); // not yet created: --start must create it 0700
}

function cli(dir: string, over: Partial<ConnectCliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const { client, calls } = fakeClient();
  const store = new MemoryStore();
  const deps: ConnectCliDeps = {
    env: { OBMCP_HOME: dir },
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    open: async () => {
      throw new Error("must not open a browser");
    },
    readLine: async () => {
      throw new Error("must not read stdin");
    },
    isTTY: false,
    loadConfig: () => baseConfig(),
    openStore: async () => store,
    client,
    now: () => NOW,
    createState: () => STATE,
    ...over,
  };
  const json = () => JSON.parse(out.join(""));
  return { deps, out, err, calls, store, json };
}

const REDIRECTED = `https://localhost/obmcp-callback?code=secret-code&state=${STATE}`;

test("connect --start writes pending-connect.json (0600, dir 0700) and prints only auth_url and expires_at", async () => {
  const dir = await tempHome();
  const run = cli(dir);
  assert.equal(await connectCommand(["--start", "--json"], run.deps), 0);
  assert.deepEqual(run.json(), {
    auth_url: "https://bank.example/auth",
    expires_at: new Date(NOW.getTime() + PENDING_TTL_MS).toISOString(),
  });
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  const pendingPath = join(dir, "pending-connect.json");
  assert.equal((await stat(pendingPath)).mode & 0o777, 0o600);
  const pending = JSON.parse(await readFile(pendingPath, "utf8"));
  assert.deepEqual(Object.keys(pending).sort(), ["createdAt", "state", "validUntil"]);
  assert.equal(pending.state, STATE);
  assert.equal(pending.createdAt, NOW.toISOString());
  assert.equal(run.calls.start[0]?.state, STATE);
  assert.ok(!run.out.join("").includes(STATE));
});

test("connect --finish completes the connection and removes pending-connect.json", async () => {
  const dir = await tempHome();
  const start = cli(dir);
  await connectCommand(["--start", "--json"], start.deps);
  const finish = cli(dir, {
    now: () => new Date(NOW.getTime() + PENDING_TTL_MS - 1),
    createState: () => {
      throw new Error("finish must reuse the saved state");
    },
  });
  assert.equal(await connectCommand(["--finish", REDIRECTED, "--json"], finish.deps), 0);
  assert.deepEqual(finish.json(), { connected: true, consent_expires_at: "2026-06-01T00:00:00.000Z" });
  assert.deepEqual(finish.calls.created, ["secret-code"]);
  assert.equal((await finish.store.getConnection("local"))?.sessionId, "new-session");
  await assert.rejects(stat(join(dir, "pending-connect.json")), { code: "ENOENT" });
  const printed = finish.out.join("") + finish.err.join("");
  assert.ok(!printed.includes("secret-code") && !printed.includes("new-session"));
});

test("connect --finish without a pending attempt is no_pending_connect", async () => {
  const dir = await tempHome();
  const run = cli(dir);
  assert.equal(await connectCommand(["--finish", REDIRECTED, "--json"], run.deps), 1);
  assert.deepEqual(run.json(), {
    connected: false,
    code: "no_pending_connect",
    message: "There is no connect attempt to finish.",
    fix: "obmcp connect --start",
  });
  assert.deepEqual(run.calls.created, []);
});

test("connect --finish after 10 minutes is pending_expired", async () => {
  const dir = await tempHome();
  await connectCommand(["--start", "--json"], cli(dir).deps);
  const run = cli(dir, { now: () => new Date(NOW.getTime() + PENDING_TTL_MS + 1) });
  assert.equal(await connectCommand(["--finish", REDIRECTED, "--json"], run.deps), 1);
  assert.equal(run.json().code, "pending_expired");
  assert.equal(run.json().fix, "obmcp connect --start");
  assert.deepEqual(run.calls.created, []);
});

test("connect --finish with another attempt's state is state_mismatch and removes pending-connect.json", async () => {
  const dir = await tempHome();
  await connectCommand(["--start", "--json"], cli(dir).deps);
  const run = cli(dir);
  const code = await connectCommand(
    ["--finish", "https://localhost/obmcp-callback?code=c&state=other", "--json"],
    run.deps,
  );
  assert.equal(code, 1);
  assert.equal(run.json().code, "state_mismatch");
  assert.match(run.json().fix, /obmcp connect --start/);
  assert.deepEqual(run.calls.created, []);
  assert.equal(await run.store.getConnection("local"), null);
  await assert.rejects(stat(join(dir, "pending-connect.json")), { code: "ENOENT" });
});

test("connect --finish with a malformed pending file is no_pending_connect", async () => {
  const dir = await tempHome();
  await connectCommand(["--start", "--json"], cli(dir).deps);
  await writeFile(join(dir, "pending-connect.json"), "{oops", { mode: 0o600 });
  const run = cli(dir);
  assert.equal(await connectCommand(["--finish", REDIRECTED, "--json"], run.deps), 1);
  assert.equal(run.json().code, "no_pending_connect");
});

test("connect --finish without a URL is invalid_arguments", async () => {
  const run = cli(await tempHome());
  assert.equal(await connectCommand(["--finish", "--json"], run.deps), 1);
  assert.equal(run.json().code, "invalid_arguments");
});

test("plain connect in paste mode without a TTY is needs_terminal", async () => {
  const run = cli(await tempHome());
  assert.equal(await connectCommand(["--json"], run.deps), 1);
  assert.deepEqual(run.json(), {
    connected: false,
    code: "needs_terminal",
    message: "Paste mode needs an interactive terminal; stdin is not a TTY.",
    fix: "obmcp connect --start",
  });
  assert.deepEqual(run.calls.start, []);
});

test("plain connect in listen mode works without a TTY", async () => {
  const port = await freePort();
  const redirectUrl = `http://127.0.0.1:${port}/obmcp-callback`;
  const run = cli(await tempHome(), {
    loadConfig: () => baseConfig({ redirectUrl }),
    open: async () => {
      await fetch(`${redirectUrl}?code=abc&state=${STATE}`);
    },
  });
  assert.equal(await connectCommand(["--json"], run.deps), 0);
  assert.equal(run.json().connected, true);
});
