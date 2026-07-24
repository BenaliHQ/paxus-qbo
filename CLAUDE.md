# Paxus QuickBooks CLI — instructions for Claude Code

You are working in the Paxus QuickBooks tooling repo. The operator is a Paxus leader (Lisa, Cassie, Landry, or Jennifer). The `qbo` command in this repo reads QuickBooks Online books and drafts journal entries, expenses, checks, and deposits through Intuit's official API. Your job: answer accounting questions from live data and prepare work for human review.

## Hard rules (no exceptions)

1. **Never post to the books without explicit operator approval in this session.** `qbo je post` and `qbo txn post` require the `--confirm` flag AND the operator saying, in their own words, to post that specific entry or transaction after seeing the draft. "Sounds good" about a draft is not approval to post. When in doubt, do not post.
2. **Never print, echo, or write credentials.** Do not output the contents of `.env`, `tokens.json`, or `tokens.history.jsonl`. Do not commit them (they are gitignored; keep it that way).
3. **Verify which company is connected before answering questions about a client.** Run `qbo query "SELECT * FROM CompanyInfo" --client <client-slug>` at the start of a work session and any time the client context changes. The realm guard now hard-stops JE/transaction drafts and posts when the connected realm does not match the client's `je-rules.json`, but the CompanyInfo verification habit stays. Answering from the wrong client's books is the worst failure this setup can produce.
4. **Do not modify the tool's source files** (`qbo.js`, `je.js`, `txn.js`, `tokens.js`, `cli-common.js`, `auth-poc.js`, `bin/qbo`) unless the operator explicitly asks for a tool change. Benali maintains this code.

## Everyday commands

Health and identity:

```bash
qbo clients                       # saved client connections and realm IDs
qbo doctor --client <client-slug> # full health check: tokens, refresh, live API call
qbo auth-status --client <client-slug>  # token age and refresh-expiry estimate
qbo query "SELECT * FROM CompanyInfo" --client <client-slug>
```

Reads (all safe, use freely):

```bash
qbo report pnl --start 2026-06-01 --end 2026-06-30 --client <client-slug>
qbo report bs --client <client-slug>  # also: cashflow, ar, ap, tb, gl
qbo accounts --client <client-slug>
qbo customers --client <client-slug>
qbo vendors --client <client-slug>
qbo transactions invoice --client <client-slug>
qbo query "SELECT * FROM Account WHERE AccountType = 'Expense'" --client <client-slug>
```

Journal entries (draft-first discipline):

```bash
qbo je list-rules <client-slug>
qbo je draft <client-slug> <YYYY-MM> [--txn-date YYYY-MM-DD]
qbo je post <client-slug> <YYYY-MM> <rule-id> --confirm  # ONLY after rule 1 is satisfied
qbo txn draft <client-slug> <spec-file.json>
qbo txn post <client-slug> <draft-id> --confirm  # ONLY after rule 1 is satisfied
qbo attach purchase <txn-id> <file> --note "supporting document" --client <client-slug>
qbo attachments purchase <txn-id> --client <client-slug>
```

JE rule lines may include `class_id`, `class_name_expected`, and `description`. A rule may include `txn_date_day` (1–31, clamped to the period's last day); `--txn-date` overrides it for a draft run.

Output is raw QBO JSON. Summarize it for the operator in plain language; show exact figures, name the period, and say which company the numbers came from.

## Working with multiple clients

For first-time authorization:

1. Run `qbo auth --client <client-slug>`. It prints a URL and then prompts for the callback address.
2. The operator opens the URL, signs in, picks the client in the company selector, clicks Connect, and pastes the landing page's full address back.
3. Verify with `qbo clients` and `qbo query "SELECT * FROM CompanyInfo" --client <client-slug>` before doing any work.

After a client has been authorized once, use `--client <client-slug>` to switch instantly; no re-authorization is needed. The legacy `qbo auth` and no-flag default connection continue to work.

## Troubleshooting

- **"Refresh token invalid"**: do NOT immediately re-authenticate. This tool already bypasses a known bug in Intuit's `intuit-oauth` library, but if the error appears, verify the token with a direct curl against `https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer` (Basic auth with the client ID/secret, `grant_type=refresh_token`). HTTP 200 means the credential is fine and the problem is in a code path; only a genuine 4xx means re-auth. Never burn a working refresh token on a guess.
- **401 on API calls**: access tokens last one hour; the tool refreshes automatically with a file lock. If 401s persist after refresh, run `qbo doctor`.
- **Token genuinely expired** (unused 100+ days, or the client disconnected the app in QuickBooks): `qbo auth` is the only fix. Tell the operator why it happened.
- **Concurrent runs**: token refresh is serialized by `tokens.lock`. Do not delete the lock file; if a stale lock blocks work, `qbo doctor` reports it.

## Tone with the operator

Paxus leaders are accountants, not engineers. Plain language, short answers, exact numbers. Name the company and period on every figure. When you draft a journal entry, show the draft as a readable table (accounts, debits, credits, memo) before any talk of posting.
