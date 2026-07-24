#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
try {
  require('dotenv').config({ path: path.resolve(__dirname, '.env') });
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}
const tokenStore = require('./tokens');
const {
  parseCliArgs,
  validateClientSlug,
  fetchClasses,
  validateLineClasses,
} = require('./cli-common');

const ENV = process.argv.includes('--sandbox') ? 'sandbox' : 'production';
const IS_SANDBOX = ENV === 'sandbox';
const CLIENT_ID = IS_SANDBOX ? process.env.QBO_SANDBOX_CLIENT_ID : process.env.QBO_CLIENT_ID;
const CLIENT_SECRET = IS_SANDBOX ? process.env.QBO_SANDBOX_CLIENT_SECRET : process.env.QBO_CLIENT_SECRET;
const API_BASE = IS_SANDBOX
  ? 'https://sandbox-quickbooks.api.intuit.com'
  : 'https://quickbooks.api.intuit.com';

async function refreshIfNeeded(client) {
  return tokenStore.ensureFresh({
    env: ENV,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    client,
  });
}

function getClient(tokens) {
  const QuickBooks = require('node-quickbooks');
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
  validateClientSlug(clientSlug);
  const rulesPath = path.join(__dirname, 'clients', clientSlug, 'je-rules.json');
  if (!fs.existsSync(rulesPath)) {
    console.error(`No rules found at ${rulesPath}`);
    process.exit(1);
  }
  return { ...JSON.parse(fs.readFileSync(rulesPath, 'utf8')), client: clientSlug };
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
  const day = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${period}-${String(day).padStart(2, '0')}`;
}

function periodInRange(period, range) {
  if (!range) return true;
  if (range.start && period < range.start) return false;
  if (range.end && period > range.end) return false;
  return true;
}

function txnDateForRule(rule, period, override) {
  if (override) return override;
  if (rule.txn_date_day !== undefined && rule.txn_date_day !== null) {
    if (!Number.isInteger(rule.txn_date_day) || rule.txn_date_day < 1 || rule.txn_date_day > 31) {
      throw new Error(`Rule "${rule.id || rule.name}" has an invalid txn_date_day; use an integer from 1 to 31.`);
    }
    const lastDay = Number(lastDayOfPeriod(period).slice(-2));
    return `${period}-${String(Math.min(rule.txn_date_day, lastDay)).padStart(2, '0')}`;
  }
  return lastDayOfPeriod(period);
}

function validateTxnDateOverride(value, period) {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('--txn-date must use YYYY-MM-DD format.');
  }
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid --txn-date "${value}".`);
  }
  if (!value.startsWith(`${period}-`)) {
    console.warn(`WARNING: --txn-date ${value} falls outside drafted period ${period}; using it as requested.`);
  }
  return value;
}

// --- Build JE payload ---

function buildJEPayload(rule, period, clientConfig, txnDateOverride) {
  const override = typeof txnDateOverride === 'object'
    ? txnDateOverride?.txnDate || txnDateOverride?.txn_date
    : txnDateOverride;
  const txnDate = txnDateForRule(rule, period, override);
  const memo = (rule.memo_template || rule.name)
    .replace('{period_label}', periodLabel(period))
    .replace('{period}', period);

  const lines = rule.lines.map(l => {
    const detail = {
      PostingType: l.posting,
      AccountRef: { value: String(l.account_id) },
    };
    if (l.class_id !== undefined && l.class_id !== null && l.class_id !== '') {
      detail.ClassRef = { value: String(l.class_id) };
    }
    return {
      Description: l.description || rule.name,
      Amount: l.amount,
      DetailType: 'JournalEntryLineDetail',
      JournalEntryLineDetail: detail,
    };
  });

  return {
    TxnDate: txnDate,
    PrivateNote: memo,
    Line: lines
  };
}

// --- Validation ---

async function validateAgainstQBO(payload, rule, qbo, classes = []) {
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

  issues.push(...validateLineClasses(rule.lines, classes));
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
  lines.push('| Posting | Account | Class | Description | Amount |');
  lines.push('|---|---|---|---|---:|');
  for (let index = 0; index < rule.lines.length; index++) {
    const l = rule.lines[index];
    const r = l._resolved || {};
    const className = l.class_id
      ? (l._resolvedClass?.name || l.class_name_expected || `? [${l.class_id}]`)
      : '—';
    lines.push(
      `| ${l.posting} | [${l.account_id}] ${r.name || l.account_name_expected || '?'} | ${className} | ${payload.Line[index].Description} | ${fmt(l.amount)} |`
    );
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

function tokenClientFor(clientSlug) {
  const scoped = tokenStore.pathsFor(IS_SANDBOX, clientSlug);
  return fs.existsSync(scoped.tokens) ? clientSlug : null;
}

function assertRealm(cfg, tokens, clientSlug) {
  if (cfg.realm_id && String(tokens.realm_id) !== String(cfg.realm_id)) {
    throw new Error(
      `Connected company (realm ${tokens.realm_id}) is not ${cfg.client_display_name || clientSlug} ` +
      `(realm ${cfg.realm_id}). Run: qbo auth --client ${clientSlug}`
    );
  }
}

async function draft(clientSlug, period, txnDateOverride) {
  if (!/^\d{4}-\d{2}$/.test(period || '')) {
    throw new Error('Draft period must use YYYY-MM format.');
  }
  const override = validateTxnDateOverride(txnDateOverride, period);
  const cfg = loadClientRules(clientSlug);
  const tokenClient = tokenClientFor(clientSlug);
  const tokens = await refreshIfNeeded(tokenClient);
  assertRealm(cfg, tokens, clientSlug);
  const qbo = getClient(tokens);

  const draftDir = path.join(__dirname, 'drafts', clientSlug, period);
  fs.mkdirSync(draftDir, { recursive: true });

  console.log(`\n=== Drafting JEs for ${cfg.client_display_name} — ${periodLabel(period)} ===\n`);

  const eligibleRules = cfg.rules.filter(rule =>
    rule.active !== false && periodInRange(period, rule.active_periods)
  );
  const needsClasses = eligibleRules.some(rule =>
    rule.lines.some(line => line.class_id !== undefined && line.class_id !== null && line.class_id !== '')
  );
  const classes = needsClasses ? await fetchClasses(tokens, API_BASE) : [];

  let drafted = 0, skipped = 0;
  for (const rule of cfg.rules) {
    if (rule.active === false) { skipped++; continue; }
    if (!periodInRange(period, rule.active_periods)) {
      console.log(`SKIP  ${rule.id} — period ${period} outside active range`);
      skipped++;
      continue;
    }

    const payload = buildJEPayload(rule, period, cfg, override);
    const issues = await validateAgainstQBO(payload, rule, qbo, classes);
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

  const tokenClient = tokenClientFor(clientSlug);
  const tokens = await refreshIfNeeded(tokenClient);
  assertRealm(cfg, tokens, clientSlug);
  const qbo = getClient(tokens);

  console.log(`\nPosting JE to ${cfg.client_display_name} (${ENV})...`);
  const result = await promisify(qbo, 'createJournalEntry', payload);

  const audit = {
    posted_at: new Date().toISOString(),
    client: clientSlug,
    realm_id: tokens.realm_id,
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
  const parsed = parseCliArgs(process.argv.slice(2));
  const args = parsed.args.filter(a => a !== '--confirm');
  const cmd = args[0];

  if (!cmd || cmd === 'help') {
    console.log(`
JE — Journal Entry draft/post engine

Usage:
  node je.js clients                            List clients with je-rules
  node je.js list-rules <client>                Show rules for a client
  node je.js draft <client> <period> [--txn-date YYYY-MM-DD]
                                                Draft all active rules for the period (YYYY-MM)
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
  node je.js draft <client-slug> 2026-04 --txn-date 2026-04-15
`);
    return;
  }

  const positionalClient = args[1] || parsed.client;
  if (parsed.client && args[1] && parsed.client !== args[1]) {
    throw new Error(
      `The positional client "${args[1]}" does not match --client "${parsed.client}".`
    );
  }
  const txnDateIndex = args.indexOf('--txn-date');
  const txnDateOverride = txnDateIndex >= 0 ? args[txnDateIndex + 1] : null;
  if (txnDateIndex >= 0 && !txnDateOverride) {
    throw new Error('--txn-date requires a YYYY-MM-DD value.');
  }

  switch (cmd) {
    case 'clients':
      console.log('\nClients:');
      for (const c of listClients()) console.log('  ' + c);
      console.log('');
      break;
    case 'list-rules':
      await listRules(positionalClient);
      break;
    case 'draft':
      await draft(positionalClient, args[2], txnDateOverride);
      break;
    case 'post':
      await post(positionalClient, args[2], args[3]);
      break;
    default:
      console.error(`Unknown command: ${cmd}. Run "node je.js help" for usage.`);
      process.exit(1);
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Error:', err.message || JSON.stringify(err, null, 2));
    process.exit(1);
  });
}

module.exports = {
  buildJEPayload,
  txnDateForRule,
  lastDayOfPeriod,
  validateTxnDateOverride,
};
