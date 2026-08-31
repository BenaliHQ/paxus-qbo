#!/usr/bin/env node
require('dotenv').config({ path: require('path').resolve(__dirname, '.env') });

const QuickBooks = require('node-quickbooks');
const fs = require('fs');
const path = require('path');
const tokenStore = require('./tokens');

const ENV = process.argv.includes('--sandbox') ? 'sandbox' : 'production';
const IS_SANDBOX = ENV === 'sandbox';
const CLIENT_ID = IS_SANDBOX ? process.env.QBO_SANDBOX_CLIENT_ID : process.env.QBO_CLIENT_ID;
const CLIENT_SECRET = IS_SANDBOX ? process.env.QBO_SANDBOX_CLIENT_SECRET : process.env.QBO_CLIENT_SECRET;

async function refreshIfNeeded() {
  return tokenStore.ensureFresh({ env: ENV, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
}

function getClient(tokens) {
  return new QuickBooks(
    CLIENT_ID, CLIENT_SECRET, tokens.access_token, false,
    tokens.realm_id, IS_SANDBOX, false, null, '2.0', tokens.refresh_token
  );
}

function promisify(qbo, method, ...args) {
  return new Promise((resolve, reject) => {
    qbo[method](...args, (err, data) => err ? reject(err) : resolve(data));
  });
}

// --- Rule loading ---

function loadClientRules(clientSlug) {
  const rulesPath = path.join(__dirname, 'clients', clientSlug, 'je-rules.json');
  if (!fs.existsSync(rulesPath)) {
    console.error(`No rules found at ${rulesPath}`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
}

function listClients() {
  const clientsDir = path.join(__dirname, 'clients');
  if (!fs.existsSync(clientsDir)) return [];
  return fs.readdirSync(clientsDir).filter(d =>
    fs.statSync(path.join(clientsDir, d)).isDirectory() &&
    fs.existsSync(path.join(clientsDir, d, 'je-rules.json'))
  );
}

// --- Period helpers ---

function periodLabel(period) {
  const [y, m] = period.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });
}

function lastDayOfPeriod(period) {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(y, m, 0);
  return d.toISOString().slice(0, 10);
}

function periodInRange(period, range) {
  if (!range) return true;
  if (range.start && period < range.start) return false;
  if (range.end && period > range.end) return false;
  return true;
}

// --- Build JE payload ---

function buildJEPayload(rule, period, clientConfig) {
  const txnDate = rule.txn_date || lastDayOfPeriod(period);
  const memo = (rule.memo_template || rule.name)
    .replace('{period_label}', periodLabel(period))
    .replace('{period}', period);

  const lines = rule.lines.map((l, idx) => {
    const detail = {
      PostingType: l.posting,
      AccountRef: { value: String(l.account_id) }
    };
    // Class support: attach ClassRef when the rule line specifies a class_id.
    if (l.class_id) detail.ClassRef = { value: String(l.class_id) };
    return {
      Description: l.description || rule.name,
      Amount: l.amount,
      DetailType: 'JournalEntryLineDetail',
      JournalEntryLineDetail: detail
    };
  });

  return {
    TxnDate: txnDate,
    PrivateNote: memo,
    Line: lines
  };
}

// --- Validation ---

async function validateAgainstQBO(payload, rule, qbo) {
  const issues = [];

  // Tie-out: debits must equal credits
  const debits = rule.lines.filter(l => l.posting === 'Debit').reduce((s, l) => s + l.amount, 0);
  const credits = rule.lines.filter(l => l.posting === 'Credit').reduce((s, l) => s + l.amount, 0);
  if (Math.abs(debits - credits) > 0.001) {
    issues.push(`UNBALANCED: debits=$${debits.toFixed(2)} credits=$${credits.toFixed(2)}`);
  }

  // Resolve each account ID against live QBO
  for (const l of rule.lines) {
    try {
      const acct = await promisify(qbo, 'getAccount', String(l.account_id));
      if (l.account_name_expected && acct.Name !== l.account_name_expected) {
        issues.push(`ACCOUNT MISMATCH [${l.account_id}]: expected "${l.account_name_expected}", got "${acct.Name}"`);
      }
      l._resolved = { name: acct.Name, type: acct.AccountType, subtype: acct.AccountSubType };
    } catch (e) {
      issues.push(`ACCOUNT NOT FOUND [${l.account_id}]: ${e.message || e.fault?.error?.[0]?.Message || 'unknown error'}`);
    }
  }

  return issues;
}

// --- Markdown preview ---

function fmt(n) { return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

function previewMarkdown(rule, payload, period, clientConfig, issues) {
  const lines = [];
  lines.push(`# Draft Journal Entry — ${rule.name}`);
  lines.push('');
  lines.push(`- **Client:** ${clientConfig.client_display_name} (realm ${clientConfig.realm_id})`);
  lines.push(`- **Period:** ${periodLabel(period)}`);
  lines.push(`- **Posting date:** ${payload.TxnDate}`);
  lines.push(`- **Rule:** ${rule.id}`);
  lines.push(`- **Memo:** ${payload.PrivateNote}`);
  lines.push('');
  lines.push('## Lines');
  lines.push('');
  lines.push('| Posting | Account | Class | Type | Amount |');
  lines.push('|---|---|---|---|---:|');
  for (const l of rule.lines) {
    const r = l._resolved || {};
    lines.push(`| ${l.posting} | [${l.account_id}] ${r.name || l.account_name_expected || '?'} | ${l.class_name_expected || '—'} | ${r.type || '?'} | ${fmt(l.amount)} |`);
  }
  const debits = rule.lines.filter(l => l.posting === 'Debit').reduce((s, l) => s + l.amount, 0);
  const credits = rule.lines.filter(l => l.posting === 'Credit').reduce((s, l) => s + l.amount, 0);
  lines.push('');
  lines.push(`**Tie-out:** Debits ${fmt(debits)} = Credits ${fmt(credits)} ${Math.abs(debits - credits) < 0.001 ? '✓' : '✗'}`);
  lines.push('');
  if (issues.length) {
    lines.push('## ⚠️ Validation issues');
    lines.push('');
    for (const i of issues) lines.push(`- ${i}`);
    lines.push('');
  } else {
    lines.push('**Validation:** All accounts resolved against live QBO chart of accounts. ✓');
    lines.push('');
  }
  lines.push('## Status');
  lines.push('');
  lines.push('**DRAFT** — not posted to QBO.');
  lines.push('');
  lines.push(`To post: \`node je.js post ${clientConfig.client} ${period} ${rule.id} --confirm\``);
  return lines.join('\n');
}

// --- Commands ---

async function listRules(clientSlug) {
  const cfg = loadClientRules(clientSlug);
  console.log(`\n${cfg.client_display_name} — ${cfg.rules.length} rule(s):\n`);
  for (const r of cfg.rules) {
    const status = r.active === false ? '[INACTIVE]' : '[active]';
    const range = r.active_periods ? ` (${r.active_periods.start || '...'} → ${r.active_periods.end || '...'})` : '';
    console.log(`  ${status} ${r.id}`);
    console.log(`    ${r.name}`);
    console.log(`    type: ${r.type}, frequency: ${r.frequency}${range}`);
    console.log('');
  }
}

async function draft(clientSlug, period) {
  const cfg = loadClientRules(clientSlug);
  const tokens = await refreshIfNeeded();
  const qbo = getClient(tokens);

  const draftDir = path.join(__dirname, 'drafts', clientSlug, period);
  fs.mkdirSync(draftDir, { recursive: true });

  console.log(`\n=== Drafting JEs for ${cfg.client_display_name} — ${periodLabel(period)} ===\n`);

  let drafted = 0, skipped = 0;
  for (const rule of cfg.rules) {
    if (rule.active === false) { skipped++; continue; }
    if (!periodInRange(period, rule.active_periods)) {
      console.log(`SKIP  ${rule.id} — period ${period} outside active range`);
      skipped++;
      continue;
    }

    const payload = buildJEPayload(rule, period, cfg);
    const issues = await validateAgainstQBO(payload, rule, qbo);
    const preview = previewMarkdown(rule, payload, period, cfg, issues);

    const previewPath = path.join(draftDir, `${rule.id}.md`);
    const payloadPath = path.join(draftDir, `${rule.id}.json`);
    fs.writeFileSync(previewPath, preview);
    fs.writeFileSync(payloadPath, JSON.stringify(payload, null, 2));

    console.log(`DRAFT ${rule.id}${issues.length ? '  [' + issues.length + ' issue(s)]' : ''}`);
    console.log(`      preview: ${previewPath}`);
    console.log(`      payload: ${payloadPath}`);
    console.log('');
    drafted++;
  }

  console.log(`Done. ${drafted} drafted, ${skipped} skipped. NOTHING posted to QBO.\n`);
}

async function post(clientSlug, period, ruleId) {
  if (!process.argv.includes('--confirm')) {
    console.error('\nRefusing to post without --confirm flag.\n');
    console.error('This will write a real Journal Entry to QBO. Re-run with --confirm to proceed.\n');
    process.exit(1);
  }

  const cfg = loadClientRules(clientSlug);
  const payloadPath = path.join(__dirname, 'drafts', clientSlug, period, `${ruleId}.json`);
  if (!fs.existsSync(payloadPath)) {
    console.error(`No draft found at ${payloadPath}. Run draft first.`);
    process.exit(1);
  }
  const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));

  const tokens = await refreshIfNeeded();
  const qbo = getClient(tokens);

  console.log(`\nPosting JE to ${cfg.client_display_name} (${ENV})...`);
  const result = await promisify(qbo, 'createJournalEntry', payload);

  const audit = {
    posted_at: new Date().toISOString(),
    client: clientSlug,
    realm_id: cfg.realm_id,
    environment: ENV,
    period,
    rule_id: ruleId,
    qbo_je_id: result.Id,
    qbo_doc_number: result.DocNumber,
    payload
  };
  const auditPath = path.join(__dirname, 'drafts', clientSlug, period, `${ruleId}.posted.json`);
  fs.writeFileSync(auditPath, JSON.stringify(audit, null, 2));

  console.log(`\n=== POSTED ===`);
  console.log(`QBO JE ID: ${result.Id}`);
  console.log(`Audit log: ${auditPath}\n`);
}

// --- CLI ---

async function main() {
  const args = process.argv.slice(2).filter(a => a !== '--sandbox' && a !== '--production' && a !== '--confirm');
  const cmd = args[0];

  if (!cmd || cmd === 'help') {
    console.log(`
JE — Journal Entry draft/post engine

Usage:
  node je.js clients                            List clients with je-rules
  node je.js list-rules <client>                Show rules for a client
  node je.js draft <client> <period>            Draft all active rules for the period (YYYY-MM)
  node je.js post <client> <period> <rule-id> --confirm   Post a drafted JE to QBO

Environment: ${ENV} (default: production; pass --sandbox to switch)

Draft outputs:
  drafts/<client>/<period>/<rule-id>.md       Human preview
  drafts/<client>/<period>/<rule-id>.json     QBO API payload

Post outputs:
  drafts/<client>/<period>/<rule-id>.posted.json   Audit log with QBO JE ID

Examples:
  node je.js clients
  node je.js list-rules <client-slug>
  node je.js draft <client-slug> 2026-04
`);
    return;
  }

  switch (cmd) {
    case 'clients':
      console.log('\nClients:');
      for (const c of listClients()) console.log('  ' + c);
      console.log('');
      break;
    case 'list-rules':
      await listRules(args[1]);
      break;
    case 'draft':
      await draft(args[1], args[2]);
      break;
    case 'post':
      await post(args[1], args[2], args[3]);
      break;
    default:
      console.error(`Unknown command: ${cmd}. Run "node je.js help" for usage.`);
      process.exit(1);
  }
}

main().catch(err => {
  console.error('Error:', err.message || JSON.stringify(err, null, 2));
  process.exit(1);
});
