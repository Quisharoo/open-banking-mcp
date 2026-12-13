# open-banking-mcp

A local, read-only MCP server that lets your AI agent read your own bank transactions through your own Enable Banking app and classify them locally.

## use

You need Node.js 22 or later and your own [Enable Banking](https://enablebanking.com) app: its application ID and private key PEM file, with `https://localhost/obmcp-callback` whitelisted as a redirect URL. Only Revolut (Ireland) is tested.

Build from source. The package is `@quisharoo/open-banking-mcp` and is not published to npm. Don't use `npx open-banking-mcp`: that unscoped npm name belongs to an unrelated package.

```sh
git clone https://github.com/Quisharoo/open-banking-mcp
cd open-banking-mcp
npm ci && npm run build
```

Write `~/.config/open-banking-mcp/config.json` (mode 600):

```json
{ "applicationId": "<application ID>", "privateKeyPath": "/absolute/path/to/private.pem" }
```

Then connect your bank, register the server with your agent and check it:

```sh
node dist/cli.js connect        # approve at your bank, paste back the redirected URL
claude mcp add bank -- node "$PWD/dist/cli.js" mcp
node dist/cli.js doctor         # prints JSON; exits 0 only when everything works
```

[AGENTS.md](AGENTS.md) is the full setup guide: the two-step connect flow for agents, optional config keys, every error code and its fix, and what is stored on disk. [docs/mcp-financial-contract.md](docs/mcp-financial-contract.md) describes the tools.

To try the recurring payment logic without a bank account, run its tests on synthetic data:

```sh
node --import tsx --test src/lib/analysis/recurring.test.ts
```

## how it works

Transactions are never stored. Each tool call fetches them from the bank, so there is no copy of your history to leak or go stale. The local store holds only the encrypted bank session reference, fetch metadata, your classification rules and one-off labels, and opaque hashes of transaction identities.

Labels have to survive a reconnect, when the bank session and account IDs change. So a transaction's reference is an HMAC of the bank's cross-session account identification and the transaction's own bank reference, keyed from the local store key. When that evidence is missing, duplicated or contradictory, the transaction is still readable but can't be labelled, rather than risk attaching a label to the wrong transaction.

Every CLI and tool error carries `{ code, message, fix }`, so an agent can repair setup by itself.

## develop

```sh
npm run typecheck && npm test && npm run build
```

The tests use synthetic data and never contact a bank. `npm run check:private` rejects maintainer-specific strings listed in `OBMCP_PRIVATE_PATTERNS` or an untracked `.private-patterns` file.

## license

MIT, see [LICENSE](LICENSE).
