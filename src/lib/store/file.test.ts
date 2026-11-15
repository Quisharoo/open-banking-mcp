import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { FinancialRule } from "../analysis/classification.js";
import { FileStore, StoreError } from "./file.js";
import { storeContract } from "./store-contract.js";

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A not-yet-created config dir inside a fresh temp root. */
async function freshDir() {
  const root = await mkdtemp(join(tmpdir(), "obmcp-filestore-"));
  roots.push(root);
  return join(root, "config");
}

function rule(id: string): FinancialRule {
  return {
    id,
    priority: 0,
    merchant_text: "Synthetic merchant",
    direction: "debit",
    except_amount: null,
    purpose: "business",
    project: null,
    flow_kind: null,
  };
}

const SECRET = "synthetic-session-secret-0123456789";

storeContract("FileStore", async () =>
  FileStore.open(await freshDir(), { createKey: true }),
);

describe("FileStore on disk", () => {
  test("store.json never contains the plaintext session id", async () => {
    const dir = await freshDir();
    const store = await FileStore.open(dir, { createKey: true });
    await store.saveConnection({
      subject: "s",
      sessionId: SECRET,
      country: "IE",
      provider: "Synthetic Bank",
    });
    const raw = await readFile(join(dir, "store.json"), "utf8");
    assert.equal(raw.includes(SECRET), false);
    assert.equal(JSON.parse(raw).version, 1);
    const reopened = await FileStore.open(dir);
    assert.equal((await reopened.getConnection("s"))?.sessionId, SECRET);
  });

  test("key and store.json have mode 0600, dir 0700", async () => {
    const dir = await freshDir();
    const store = await FileStore.open(dir, { createKey: true });
    await store.upsertRule("s", rule("r1"));
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(dir, "key"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, "store.json"))).mode & 0o777, 0o600);
    const key = Buffer.from((await readFile(join(dir, "key"), "utf8")).trim(), "base64");
    assert.equal(key.length, 32);
  });

  test("creating the key tightens a pre-existing 0755 dir to 0700", async () => {
    const dir = await freshDir();
    await mkdir(dir);
    await chmod(dir, 0o755); // explicit, so the test holds under any umask
    await FileStore.open(dir, { createKey: true });
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
  });

  test("concurrent first opens from separate processes all get the same complete key", async () => {
    // Separate processes, released together, race to create the key. Before
    // the temp-file + link() fix, losers could read a half-written key file
    // and fail with key_invalid.
    const fileTs = fileURLToPath(new URL("./file.ts", import.meta.url));
    const child = `
      const { FileStore } = await import(${JSON.stringify(fileTs)});
      const [dir, at] = process.argv.slice(-2);
      while (Date.now() < Number(at)) {}
      try {
        const store = await FileStore.open(dir, { createKey: true });
        process.stdout.write(store.referenceKey().toString("hex"));
      } catch (error) {
        process.stdout.write("ERR " + (error.code ?? error.message));
      }`;
    const dirs = await Promise.all(Array.from({ length: 3 }, () => freshDir()));
    const at = Date.now() + 2000;
    const run = (dir: string) =>
      new Promise<string>((resolve, reject) =>
        execFile(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", child, dir, String(at)],
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        ),
      );
    const rounds = await Promise.all(
      dirs.map((dir) => Promise.all(Array.from({ length: 8 }, () => run(dir)))),
    );
    for (const [index, outputs] of rounds.entries()) {
      assert.deepEqual(outputs.filter((o) => o.startsWith("ERR")), []);
      assert.equal(new Set(outputs).size, 1);
      assert.deepEqual((await readdir(dirs[index]!)).filter((n) => n.endsWith(".tmp")), []);
    }
  });

  test("open with existing store.json and no key rejects key_missing and creates no key", async () => {
    const dir = await freshDir();
    const store = await FileStore.open(dir, { createKey: true });
    await store.upsertRule("s", rule("r1"));
    await rm(join(dir, "key"));
    for (const createKey of [true, false])
      await assert.rejects(FileStore.open(dir, { createKey }), (error: unknown) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.code, "key_missing");
        return true;
      });
    assert.deepEqual((await readdir(dir)).sort(), ["store.json"]);
  });

  test("open without createKey on an empty dir rejects key_missing", async () => {
    const dir = await freshDir();
    await assert.rejects(FileStore.open(dir), (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.code, "key_missing");
      return true;
    });
  });

  test("reopening keeps the existing key", async () => {
    const dir = await freshDir();
    await FileStore.open(dir, { createKey: true });
    const first = await readFile(join(dir, "key"), "utf8");
    await FileStore.open(dir, { createKey: true });
    assert.equal(await readFile(join(dir, "key"), "utf8"), first);
  });

  test("referenceKey derives from the store key and survives reopen and reconnect", async () => {
    const dir = await freshDir();
    const store = await FileStore.open(dir, { createKey: true });
    const refKey = store.referenceKey();
    assert.equal(refKey.length, 32);
    await store.saveConnection({ subject: "local", sessionId: "first-session", country: "IE", provider: "Synthetic" });
    await store.saveConnection({ subject: "local", sessionId: "second-session", country: "IE", provider: "Synthetic" });
    assert.deepEqual(store.referenceKey(), refKey);
    const reopened = await FileStore.open(dir, { createKey: true });
    assert.deepEqual(reopened.referenceKey(), refKey);
    const other = await FileStore.open(await freshDir(), { createKey: true });
    assert.notDeepEqual(other.referenceKey(), refKey);
    const storeKey = Buffer.from((await readFile(join(dir, "key"), "utf8")).trim(), "base64");
    assert.notDeepEqual(refKey, storeKey);
  });

  test("corrupt store.json rejects store_corrupt and is never overwritten", async () => {
    for (const corrupt of [
      "{not json",
      JSON.stringify({ version: 1, subjects: {} }),
      JSON.stringify({ version: 2, subjects: [] }),
    ]) {
      const dir = await freshDir();
      await FileStore.open(dir, { createKey: true });
      await writeFile(join(dir, "store.json"), corrupt, { mode: 0o600 });
      await assert.rejects(FileStore.open(dir), (error: unknown) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.code, "store_corrupt");
        return true;
      });
      assert.equal(await readFile(join(dir, "store.json"), "utf8"), corrupt);
    }
  });

  test("an open store that finds store.json corrupt rejects writes and leaves it intact", async () => {
    const dir = await freshDir();
    const store = await FileStore.open(dir, { createKey: true });
    await store.upsertRule("s", rule("r1"));
    await writeFile(join(dir, "store.json"), "{not json", { mode: 0o600 });
    await assert.rejects(store.upsertRule("s", rule("r2")), (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.code, "store_corrupt");
      return true;
    });
    assert.equal(await readFile(join(dir, "store.json"), "utf8"), "{not json");
  });

  test("a different key rejects key_mismatch and leaves store.json intact", async () => {
    const dir = await freshDir();
    const store = await FileStore.open(dir, { createKey: true });
    await store.saveConnection({
      subject: "s",
      sessionId: SECRET,
      country: "IE",
      provider: "Synthetic Bank",
    });
    const before = await readFile(join(dir, "store.json"), "utf8");
    await writeFile(join(dir, "key"), randomBytes(32).toString("base64"), { mode: 0o600 });
    await assert.rejects(FileStore.open(dir), (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.code, "key_mismatch");
      return true;
    });
    assert.equal(await readFile(join(dir, "store.json"), "utf8"), before);
  });

  test("an invalid key file rejects key_invalid", async () => {
    const dir = await freshDir();
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(dir, "key"), Buffer.from("short").toString("base64"), { mode: 0o600 });
    await assert.rejects(FileStore.open(dir, { createKey: true }), (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.code, "key_invalid");
      return true;
    });
  });

  test("20 concurrent upserts from two instances leave valid JSON with rules", async () => {
    const dir = await freshDir();
    const a = await FileStore.open(dir, { createKey: true });
    const b = await FileStore.open(dir, { createKey: true });
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? a : b).upsertRule("s", rule(`r${index}`)),
      ),
    );
    const parsed = JSON.parse(await readFile(join(dir, "store.json"), "utf8"));
    assert.equal(parsed.version, 1);
    assert.ok((await a.listRules("s")).length >= 1);
    const leftovers = (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });

  test("one instance serialises its own concurrent writes without losing any", async () => {
    const dir = await freshDir();
    const store = await FileStore.open(dir, { createKey: true });
    await Promise.all(
      Array.from({ length: 20 }, (_, index) => store.upsertRule("s", rule(`r${index}`))),
    );
    assert.equal((await store.listRules("s")).length, 20);
  });
});
