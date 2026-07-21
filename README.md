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

## Switching to a different client

Today the tool holds one company connection at a time. To work on a different client, run `qbo auth` again and pick the other company (about two minutes). A multi-client upgrade is planned that removes this step; after it lands, you will authorize each client once and switch instantly.

Before trusting any numbers, you (or Claude) can always confirm which company is connected:

```bash
qbo query "SELECT CompanyName FROM CompanyInfo"
```

## The safety rules, in plain terms

- **Reading is unrestricted.** Reports, transactions, balances: ask freely.
- **Journal entries are draft-first.** Claude writes a draft file you can read. Nothing touches the books.
- **Posting requires you.** A post only happens with the `--confirm` flag AND your explicit say-so in the moment. Claude is instructed to refuse otherwise.
- **Credentials stay local.** The `.env` file and token files are ignored by git and never leave your machine.

## If something breaks

Run `qbo doctor` first and read what it says. Common cases:

- **"Refresh token invalid"** right after things were working: usually not a real expiry. Tell Claude Code; it knows the diagnostic to run before re-authenticating.
- **Token genuinely expired** (the tool sat unused for 100+ days): run `qbo auth` again. Two minutes.
- Anything else: ask Claude Code to run the health check and interpret it, or call Khalil.

## What this tool is not

It is not an official Intuit product (Intuit publishes the API; Benali built this tool on top of it). It does not store your QuickBooks password anywhere; access works through tokens that you can revoke at any time from inside QuickBooks (Integrations → your connected apps → Disconnect).
