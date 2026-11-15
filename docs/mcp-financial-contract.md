# Banking MCP financial contract

The MCP gives agents the same stored classifications, exact per-currency totals, connection health, and recurring-charge evidence. Bank transactions are fetched on demand. The application stores encrypted connections, fetch metadata, classification rules, one-off labels, and opaque identity evidence. It does not store a transaction history.

## Classification reads and writes

`list_classification_rules` returns the local user's rules and supported transaction overrides. Listing and editing classifications does not require active bank consent.

Bank reads require the `read:bank_data` scope. These label tools require both `read:bank_data` and the separate `write:classifications` scope. The local stdio server (`obmcp mcp`) grants both scopes to its single local user:

- `upsert_classification_rule` saves a rule by `id`.
- `delete_classification_rule` deletes a rule by `id`.
- `set_transaction_override` saves one-off labels for a supported observed `transaction_ref`. Pass only `transaction_ref` and `labels: null` to clear a one-off and resume current merchant rules or heuristic classification. A clear returns `override: null`, including when no override exists.

The server checks the write scope before calling any classification storage function. A client granted only `read:bank_data` cannot change labels. Bank tools cannot move money.

A rule matches either an exact canonical `merchant_key` or case-insensitive literal `merchant_text` in the merchant descriptor. Text is not a regular expression. Optional constraints are `exact_amount`, `except_amount`, `direction`, `account_ref`, and `zero_amount`. Amount constraints include currency and use decimal strings. Higher `priority` wins. Equal priorities use ascending rule ID. Inputs have bounded strings and reject unknown fields.

Rules assign `purpose`, nullable `project`, and nullable `flow_kind`. Purpose is `business`, `personal`, or `unassigned`. Economic flows are `expense`, `income`, `revenue`, `refund`, `transfer`, and `unknown`. A one-off override wins purpose, project, and explicit flow labels over merchant rules and generic funding defaults. Its flow cannot replace bank-backed internal movement, a refund, or a reversal.

Each MCP read loads one classification snapshot and uses it for transaction rows, exact totals, spending estimates, both comparison periods, and recurrence. A snapshot reads rules and supported overrides from one read of the local store. Changed classifications invalidate existing paging fingerprints.

## Rules start empty

New subjects start with no classification rules. Merchant aliases contain canonical names only; purpose, project and flow assignments live in the user's persisted rules. `examples/rules.example.json` shows the rule shape with neutral merchants and the project `ACME`.

Example: a debit rule for `apple` may mark nonzero bills as `ACME` business expenses except exactly EUR 4.99, which a higher-priority rule marks personal. A credit rule for `apple_distribution` marks receipts as `ACME` revenue, not gross App Store sales or profit. Currency exchange remains a transfer. Amazon Prime and Upstash have distinct merchant aliases before the broader Amazon and Vercel aliases.

## Stable references and safe overrides

For accounts with validated Enable Banking `identification_hash`, references use the bank's cross-session identification, provider, country, currency, and account type. A transaction adds its bank `entry_reference`, or `transaction_id` when no entry reference exists. A subject-scoped HMAC uses a reference key derived with HKDF-SHA256 from the local store key (info `obmcp/classification-ref/v1`), independently of the bank session and rotating account UID. Reconnecting keeps these references; replacing the store key changes them.

The provider documents `identification_hash` for matching accounts across sessions in its [API reference](https://enablebanking.com/docs/api/reference/). Local verification simulates a reconnect with rotated session and account IDs. It does not establish a real future provider reconnect outcome.

The application retains only opaque references and hashes of observed identity evidence. It does not use merchant, date, or amount similarity to reconcile transactions. Dashboard and MCP reads observe current bank identity evidence through the same policy before classification. Duplicate bank identities and contradictory evidence disable overrides conservatively, including previously saved labels. No duplicate ordinal becomes an override identity.

Optional account details may be unavailable. Those accounts remain readable with session-bound references. Transactions with missing, duplicate, or conflicting identity evidence return `override_supported: false` and an explicit `override_reason`. Supported identities return a null reason. Saving labels refuses unsupported, unknown, or other-owner references. Clearing deletes only the caller's stored override and can remove disabled labels without making an ambiguous identity eligible again. Account-filter rules using fallback session-bound references do not survive a reconnect.

Cursors remain signed for the bank session, user, fixed query, result fingerprint, and 15-minute expiry. A reconnect requires restarting paging even when transaction references remain stable. No cursor database is used.

## Errors and fixes

Every tool error has the shape `{ error: { code, message, fix }, data_status }`. `fix` is one shell command or instruction an agent can follow or relay to the user, for example `obmcp connect` for `not_connected` and `consent_expired`. `get_connection_status` reports `fix: "obmcp connect"` both when no bank is linked (`connected: false`) and when connected, as the command that relinks the bank. These fields replace the former `reconnect_url` and `connect_url` URL fields.

When Enable Banking is not configured, bank tools return `not_configured` with the configuration fix; classification tools still work. When the local store cannot be opened, every tool returns the store error code (for example `key_missing`) with a fix that never deletes data.

## Exact totals, pending charges, and response limits

`get_transaction_totals` and `find_transactions` default to `BOOK`. Decimal-string debit, credit, and net totals cover all matching bank-returned rows before pagination. Classified totals separately report each economic flow. Currencies remain separate. Bank-history completeness and card-balance reconciliation are not guaranteed.

For a `BOOK` request, `pending` reports separate `PDNG` totals with the same dates, accounts, merchant, amount, and financial filters. Pending charges never enter booked totals. A different explicit status retains its existing meaning.

`find_transactions` returns at most 50 complete rows. A row budget and a 16,000-byte serialized MCP tool-result budget can shorten the page. The result retains JSON text and structured data for client compatibility. `page_limited_by_size` reports shortening, and `next_cursor` continues after the last emitted row. Metadata that cannot fit with one row produces an explicit request error suggesting narrower filters. Full detail adds the raw merchant descriptor and classification evidence.

## Freshness and recurrence

Fetch metadata records the last attempt and `last_success`. A failed attempt preserves successful coverage. Only the latest attempt updates that state. A broad read can finish after a newer narrow attempt and independently advance `broad_success` within the same connection generation. A replacement window must finish no earlier, end no earlier, cover at least as many days, and include the previous status coverage. Daily rolling history windows qualify. The watermark describes one actual read and never combines separate windows. A replacement connection starts a new generation. Request dates, status, pagination completion, observed dates, and unknown history completeness remain explicit.

Recurring analysis consumes booked expenses and request-local successful fetch evidence. It groups streams by account, merchant, currency, purpose, and project. Weekly, fortnightly, monthly, and quarterly inference require at least three observations. Annual inference permits two. Supported concurrent amount streams can separate bills from one merchant. Month-end calendar addition clamps to the last valid day.

Business merchants with a single observation remain visible as insufficient-evidence candidates. They do not acquire a predicted billing date. `merchant_amount_changes` separately reports observed merchant amount changes across accounts, with account provenance and an explicit warning that the same subscription has not been proved. Those observations do not establish recurring identity or overdue status.

Overdue-not-observed requires supported cadence and a fresh, completed request covering the expected date through the evaluation date. It is not proof of cancellation or nonbilling. Failed reads, pending charges, insufficient history, stale coverage, and ambiguous charges cannot establish an overdue charge. `history_complete` remains `unknown` because provider pagination does not prove complete historical bank activity.

## Local verification

`npm test` covers the shared classifier and actual MCP transport, scope enforcement, reconnect identity, duplicate and conflicting identity, protected events, whole-result totals, response size, and paging.

These checks use synthetic data and never contact a bank. A real bank connection, consent renewal and reconnect are outside them; check those with `obmcp doctor`. Rules are managed through the classification tools; there is no separate rules editor.
