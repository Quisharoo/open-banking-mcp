# 0001: Enable Banking personal use

Status: accepted (from public docs, 2026-11-15). Items marked UNCONFIRMED need checking in the Enable Banking control panel or with support.

## Findings
- Free personal use: Enable Banking's terms permit free production use by private individuals, limited to "Linked Accounts" (https://enablebanking.com/terms/). A new production app is inactive until activated by linking accounts (https://enablebanking.com/docs/api/linked-accounts/). Business use needs a contract.
- Linked-account cap per app: not published. UNCONFIRMED.
- Redirect URLs: must be whitelisted on the app; unlisted ones fail with REDIRECT_URI_NOT_ALLOWED. All official examples use https. One third-party guide (Actual Budget) says only `https://` is accepted. Whether `http://127.0.0.1` or `https://localhost` is accepted: UNCONFIRMED.
- Consent validity: set by the bank, usually up to 180 days. The ASPSP list returns `maximum_consent_validity` in seconds.
- Distribution: the terms bar sharing the API or control panel with third parties and say nothing on open source. Each user registering their own app and key is plausibly fine. Never ship a shared app ID or key. Confirm with support before a public release: UNCONFIRMED.

## Decisions
- Each user brings their own Enable Banking app ID and private key. The repo ships none.
- `connect` defaults to paste mode with redirect `https://localhost/obmcp-callback`. The page fails to load, but the code stays in the address bar and never reaches a third party. Listen mode only applies to an `http://127.0.0.1:` or `http://localhost:` redirect, if the user's app accepts one.
- `valid_until` is clamped to min(180 days, ASPSP `maximum_consent_validity`).
