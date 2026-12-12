# open-banking-mcp

A local MCP server for reading transactions through your own Enable Banking app and classifying them locally.

## Try it without a bank account

If a monthly payment falls on 31 January, when do you expect it in February? The [recurring payment tests](src/lib/analysis/recurring.test.ts) cover that question with synthetic data, including leap years. You can run them without credentials or a bank connection.

With Node.js 22 or later, run these commands from the repository root.

```sh
npm ci
node --import tsx --test src/lib/analysis/recurring.test.ts
```

For the full local suite, run `npm test`, `npm run typecheck` and `npm run build`.

## Connect your own account

Read the [setup and data handling guide](AGENTS.md) before connecting. It also covers error codes and how to configure the private data check before publishing.
