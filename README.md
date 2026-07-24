# Paxus QuickBooks CLI

This tool connects your QuickBooks Online books to Claude Code. Claude runs it for you: you ask questions in plain language, Claude uses this tool to pull real numbers from QuickBooks and to draft journal entries for your review.

Built by Benali for Paxus. It talks to Intuit's official QuickBooks API. Nothing posts to the books without your explicit confirmation.

## What you can do with it

Ask Claude Code things like:

- "Check my QuickBooks connection."
- "Pull the June profit and loss."
- "Show me open invoices over 60 days."
- "Draft the monthly amortization entry, but do not post it."

Claude answers from the live books of whichever company is connected.

## One-time setup (about 15 minutes, with Khalil on the phone)

You need a Mac with [Homebrew](https://brew.sh) installed. Then, in Terminal:

**1. Install Node (if you don't have it).**

```bash
brew install node
```

**2. Get this code onto your machine.**

```bash
git clone https://github.com/BenaliHQ/paxus-qbo.git ~/paxus-qbo
cd ~/paxus-qbo
npm install
```

**3. Add the app credentials.**

```bash
cp .env.example .env
open -e .env
```

Khalil gives you the Client ID, Client Secret, and Redirect URI over a secure channel (never email or chat). Paste them into the `.env` file and save. This file stays on your machine only; it is never uploaded anywhere.

**4. Make the `qbo` command available everywhere.**

```bash
ln -sf "$(pwd)/bin/qbo" /opt/homebrew/bin/qbo
```

**5. Connect a company.**

```bash
qbo auth
```

This prints a link. Open it in your browser, sign in with your QuickBooks Online Accountant login, pick the company in the selector, and click Connect. The browser lands on a plain page (it may say "not found"; that is expected). Copy the full address from the address bar and paste it back into Terminal.

**6. Prove it works.**

```bash
qbo doctor
```

If that reports healthy, you are done. Open Claude Code in this folder and start asking questions.

## Working with multiple clients

Authorize each client once using a short slug that is easy to recognize:

```bash
qbo auth --client elm-street
```

After that, add `--client elm-street` to any command to use that company's saved connection:

```bash
qbo report pnl --start 2026-07-01 --end 2026-07-31 --client elm-street
qbo query "SELECT * FROM CompanyInfo" --client elm-street
```

See all saved connections and their QuickBooks realm IDs with:

```bash
qbo clients
```

Once each client is authorized, switching clients is instant and does not require another authorization. The old single-connection flow still works exactly as before: `qbo auth` saves the default connection, and commands without `--client` use it.

Before trusting any numbers, you (or Claude) should still confirm which company is connected:

```bash
qbo query "SELECT * FROM CompanyInfo" --client elm-street
```

## Creating expenses, checks, and deposits

These transactions use the same draft-first safety process as journal entries. First, Claude writes a small JSON spec for you:

```json
{
  "type": "check",
  "txn_date": "2026-07-24",
  "bank_account_id": "35",
  "vendor_id": "42",
  "doc_number": "1057",
  "private_note": "July owner statement — management fee",
  "lines": [
    {
      "amount": 1250.00,
      "account_id": "54",
      "class_id": "5000000000000137001",
      "description": "Mgmt fee — 12 Elm",
      "customer_id": "88"
    }
  ]
}
```

Then draft it against the live chart of accounts, classes, vendors, and customers:

```bash
qbo txn draft elm-street owner-statement.json
```

The command writes a readable preview and a QuickBooks payload, but changes nothing in QuickBooks. Review the preview first. Posting requires both your explicit approval and the `--confirm` flag:

```bash
qbo txn post elm-street 2026-07-24-check-001 --confirm
```

Use `"type": "expense"` for a cash or credit-card expense and `"type": "deposit"` for a deposit.

## Attaching documents

Attach receipts, statements, and other supporting files directly to an existing QuickBooks transaction:

```bash
qbo attach purchase 145 ~/Desktop/owner-statement.pdf --note "July owner statement"
```

Use `qbo attachments purchase 145` to list the documents already attached to that transaction. Add `--client <slug>` when using a saved client connection.

## The safety rules, in plain terms

- **Reading is unrestricted.** Reports, transactions, balances: ask freely.
- **Journal entries, expenses, checks, and deposits are draft-first.** Claude writes a draft file you can read. Nothing touches the books.
- **Posting requires you.** A post only happens with the `--confirm` flag AND your explicit say-so in the moment. Claude is instructed to refuse otherwise.
- **Credentials stay local.** The `.env` file and token files are ignored by git and never leave your machine.

## If something breaks

Run `qbo doctor` first and read what it says. Common cases:

- **"Refresh token invalid"** right after things were working: usually not a real expiry. Tell Claude Code; it knows the diagnostic to run before re-authenticating.
- **Token genuinely expired** (the tool sat unused for 100+ days): run `qbo auth` again. Two minutes.
- Anything else: ask Claude Code to run the health check and interpret it, or call Khalil.

## What this tool is not

It is not an official Intuit product (Intuit publishes the API; Benali built this tool on top of it). It does not store your QuickBooks password anywhere; access works through tokens that you can revoke at any time from inside QuickBooks (Integrations → your connected apps → Disconnect).

## What the QuickBooks API cannot do

- The bank feed / "For Review" queue is invisible to the API. The tool only sees posted transactions, so it cannot count uncoded items or see bank-feed match status.
- Bulk reclassifying an existing transaction's class or account still happens in QuickBooks' Reclassify tool. This tool now sets classes correctly when it creates a transaction.
- Production Intuit apps require an HTTPS redirect URI. Localhost only works in the development environment; this repo already defaults to the hosted callback page.
