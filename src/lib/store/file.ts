import { hkdfSync, randomBytes } from "node:crypto";
import { chmod, link, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { z } from "zod";

import type {
  FinancialRule,
  TransactionOverride,
} from "../analysis/classification.js";
import {
  decryptBankSessionId,
  encryptBankSessionId,
  KEY_BYTES,
} from "../connections/crypto.js";
import { keyPath, storePath } from "../paths.js";
import { MemoryStore, type SubjectSnapshot } from "./memory.js";
import {
  accountFetchObservationSchema,
  type AccountFetchObservation,
  type BankConnection,
  type FetchAttempt,
  type FetchRequest,
  type FetchResult,
  type ObservedIdentity,
  type SaveConnectionInput,
  type Store,
} from "./types.js";

export type StoreErrorCode =
  | "key_missing"
  | "key_invalid"
  | "key_mismatch"
  | "store_corrupt";

export class StoreError extends Error {
  constructor(
    readonly code: StoreErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "StoreError";
  }
}

export const STORE_VERSION = 1;

export const REFERENCE_KEY_INFO = "obmcp/classification-ref/v1";

export function deriveReferenceKey(storeKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", storeKey, Buffer.alloc(0), REFERENCE_KEY_INFO, 32));
}

const connectionSchema = z
  .object({
    connectionId: z.string(),
    connectedAt: z.string(),
    consentExpiresAt: z.string().nullable(),
    country: z.string(),
    provider: z.string(),
    /** encryptBankSessionId output; never the plaintext session id. */
    encryptedSessionId: z.string(),
  })
  .strict();

/**
 * On-disk format. Only the session id is encrypted; everything else is plain
 * JSON. Rules and overrides are only shape-checked here: rule-store parses
 * them fully on read.
 */
const documentSchema = z
  .object({
    version: z.literal(STORE_VERSION),
    subjects: z.array(
      z
        .object({
          subject: z.string(),
          connection: connectionSchema.nullable(),
          fetches: z.array(
            z
              .object({
                connectionId: z.string(),
                attemptId: z.string(),
                observation: accountFetchObservationSchema,
              })
              .strict(),
          ),
          rules: z.array(z.looseObject({ id: z.string() })),
          overrides: z.array(z.looseObject({ transaction_ref: z.string() })),
          identities: z.array(
            z
              .object({
                transaction_ref: z.string(),
                evidence: z.string(),
                supported: z.boolean(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();
type StoreDocument = z.infer<typeof documentSchema>;

export interface FileStoreOptions {
  /** Create the dir and a new key when neither key nor store.json exists. */
  createKey?: boolean;
}

/**
 * Store persisted to `<dir>/store.json`, with the bank session id encrypted
 * by the 32-byte key in `<dir>/key`.
 *
 * Every operation in one instance runs through a promise chain: it re-reads
 * store.json, applies the change through a MemoryStore hydrated from the file
 * (so semantics match MemoryStore exactly), and, if anything changed, writes a
 * temp file then renames it over store.json. Across processes the last write
 * wins; there is no file lock.
 */
export class FileStore implements Store {
  readonly #dir: string;
  readonly #key: Buffer;
  #tail: Promise<unknown> = Promise.resolve();

  private constructor(dir: string, key: Buffer) {
    this.#dir = dir;
    this.#key = key;
  }

  /**
   * HMAC key for classification references: HKDF-SHA256 of the store key.
   * Stable across reconnects because it never depends on the bank session.
   */
  referenceKey(): Buffer {
    return deriveReferenceKey(this.#key);
  }

  /**
   * Opens the store in `dir`. Throws StoreError `key_missing` when there is no
   * key file, unless `createKey` is set and store.json does not exist either;
   * an existing store.json never gets a new key. With `createKey: false` the
   * key is required even for an empty store, to keep the rule simple.
   * Validates store.json up front (`store_corrupt`, `key_mismatch`).
   */
  static async open(
    dir: string,
    options: FileStoreOptions = {},
  ): Promise<FileStore> {
    let key = await readKey(dir);
    if (!key) {
      if (await exists(storePath(dir)))
        throw new StoreError(
          "key_missing",
          `store.json exists but its key file is missing: ${keyPath(dir)}`,
        );
      if (!options.createKey)
        throw new StoreError(
          "key_missing",
          `No key file at ${keyPath(dir)}. Run connect to create one.`,
        );
      key = await createKey(dir);
    }
    const store = new FileStore(dir, key);
    await store.#run(async () => undefined);
    return store;
  }

  #run<T>(operation: (state: MemoryStore) => Promise<T>): Promise<T> {
    const result = this.#tail.then(async () => {
      const before = await this.#load();
      const state = MemoryStore.fromSnapshot(before);
      const value = await operation(state);
      const after = state.toSnapshot();
      if (JSON.stringify(after) !== JSON.stringify(before))
        await this.#save(after);
      return value;
    });
    this.#tail = result.catch(() => undefined);
    return result;
  }

  async #load(): Promise<SubjectSnapshot[]> {
    const path = storePath(this.#dir);
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    let document: StoreDocument;
    try {
      document = documentSchema.parse(JSON.parse(raw));
    } catch (error) {
      throw new StoreError(
        "store_corrupt",
        `${path} is not a valid version ${STORE_VERSION} store. It was left untouched.`,
        { cause: error },
      );
    }
    const snapshot = document.subjects.map(
      (row): SubjectSnapshot => ({
        subject: row.subject,
        connection: row.connection && this.#decrypt(row.subject, row.connection),
        fetches: row.fetches,
        rules: row.rules as FinancialRule[],
        overrides: row.overrides as TransactionOverride[],
        identities: row.identities,
      }),
    );
    // Normalise so an unchanged store compares equal after an operation.
    return MemoryStore.fromSnapshot(snapshot).toSnapshot();
  }

  #decrypt(
    subject: string,
    { encryptedSessionId, ...connection }: z.infer<typeof connectionSchema>,
  ): BankConnection {
    try {
      return {
        ...connection,
        subject,
        sessionId: decryptBankSessionId(encryptedSessionId, this.#key),
      };
    } catch (error) {
      throw new StoreError(
        "key_mismatch",
        `The key at ${keyPath(this.#dir)} cannot decrypt the saved bank connection.`,
        { cause: error },
      );
    }
  }

  async #save(snapshot: SubjectSnapshot[]) {
    const document: StoreDocument = {
      version: STORE_VERSION,
      subjects: snapshot.map((row) => ({
        subject: row.subject,
        connection: row.connection && {
          connectionId: row.connection.connectionId,
          connectedAt: row.connection.connectedAt,
          consentExpiresAt: row.connection.consentExpiresAt,
          country: row.connection.country,
          provider: row.connection.provider,
          encryptedSessionId: encryptBankSessionId(
            row.connection.sessionId,
            this.#key,
          ),
        },
        fetches: row.fetches,
        rules: row.rules,
        overrides: row.overrides,
        identities: row.identities,
      })),
    };
    await writeAtomic(
      storePath(this.#dir),
      `${JSON.stringify(document, null, 2)}\n`,
    );
  }

  getConnection(subject: string): Promise<BankConnection | null> {
    return this.#run((state) => state.getConnection(subject));
  }

  saveConnection(input: SaveConnectionInput): Promise<void> {
    return this.#run((state) => state.saveConnection(input));
  }

  deleteConnection(subject: string, expectedSessionId: string): Promise<boolean> {
    return this.#run((state) =>
      state.deleteConnection(subject, expectedSessionId),
    );
  }

  updateConsentExpiry(
    connection: BankConnection,
    expiresAt: string | null,
  ): Promise<void> {
    return this.#run((state) =>
      state.updateConsentExpiry(connection, expiresAt),
    );
  }

  beginAccountFetch(attempt: FetchAttempt, request: FetchRequest): Promise<boolean> {
    return this.#run((state) => state.beginAccountFetch(attempt, request));
  }

  finishAccountFetch(attempt: FetchAttempt, result: FetchResult): Promise<void> {
    return this.#run((state) => state.finishAccountFetch(attempt, result));
  }

  getAccountFetchObservations(
    connection: Pick<BankConnection, "subject" | "connectionId">,
  ): Promise<AccountFetchObservation[]> {
    return this.#run((state) => state.getAccountFetchObservations(connection));
  }

  listRules(subject: string): Promise<FinancialRule[]> {
    return this.#run((state) => state.listRules(subject));
  }

  upsertRule(subject: string, rule: FinancialRule): Promise<void> {
    return this.#run((state) => state.upsertRule(subject, rule));
  }

  deleteRule(subject: string, id: string): Promise<boolean> {
    return this.#run((state) => state.deleteRule(subject, id));
  }

  listOverrides(subject: string): Promise<TransactionOverride[]> {
    return this.#run((state) => state.listOverrides(subject));
  }

  setOverride(subject: string, override: TransactionOverride): Promise<void> {
    return this.#run((state) => state.setOverride(subject, override));
  }

  deleteOverride(subject: string, transactionRef: string): Promise<boolean> {
    return this.#run((state) => state.deleteOverride(subject, transactionRef));
  }

  observeIdentities(
    subject: string,
    identities: readonly ObservedIdentity[],
  ): Promise<void> {
    return this.#run((state) => state.observeIdentities(subject, identities));
  }

  getIdentities(subject: string): Promise<ObservedIdentity[]> {
    return this.#run((state) => state.getIdentities(subject));
  }
}

async function readKey(dir: string): Promise<Buffer | null> {
  let encoded: string;
  try {
    encoded = await readFile(keyPath(dir), "utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  const key = Buffer.from(encoded.trim(), "base64");
  if (key.length !== KEY_BYTES)
    throw new StoreError(
      "key_invalid",
      `${keyPath(dir)} must hold a base64-encoded ${KEY_BYTES}-byte key.`,
    );
  return key;
}

/**
 * Makes `dir` exist with mode 0700. An existing dir is tightened too: a dir
 * made by `mkdir -p` under a typical umask is 0755, which doctor rejects.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

/**
 * Creates the dir (0700) and a new key (0600) without replacing a concurrent
 * one. The key is fully written to a temp file first and then hard-linked
 * into place, so a concurrent opener never sees a partially written key file.
 */
async function createKey(dir: string): Promise<Buffer> {
  await ensurePrivateDir(dir);
  const key = randomBytes(KEY_BYTES);
  const temp = `${keyPath(dir)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeExclusive(temp, `${key.toString("base64")}\n`);
    await link(temp, keyPath(dir));
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readKey(dir);
    if (!existing) throw error;
    return existing;
  } finally {
    await rm(temp, { force: true });
  }
}

async function writeExclusive(path: string, contents: string) {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Writes `contents` to `path` (mode 0600) via a temp file and rename. */
export async function writeAtomic(path: string, contents: string) {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeExclusive(temp, contents);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function isNotFound(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

