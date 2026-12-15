# open-banking-mcp

A local, read-only MCP server that lets your AI agent read your own bank transactions through your own Enable Banking app and classify them locally.

## Use

[Build from source, connect your bank and register the server](AGENTS.md#install).

Run `node dist/cli.js --help` for CLI options. See the [MCP tool contract](docs/mcp-financial-contract.md) for tool inputs and results.

## Test

From the repository root, run

```sh
npm test
```

See [Development](AGENTS.md#development) for the full checks.

## License

[MIT](LICENSE)
