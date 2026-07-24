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
    CLIENT_ID,
    CLIENT_SECRET,
    tokens.access_token,
    false,
    tokens.realm_id,
    IS_SANDBOX,
    false,
    null,
    '2.0',
    tokens.refresh_token
  );
}

function promisify(qbo, method, ...args) {
  return new Promise((resolve, reject) => {
    qbo[method](...args, (err, data) => err ? reject(err) : resolve(data));
  });
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function hasAtMostTwoDecimals(amount) {
  return Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-8;
}

function validateSpec(spec) {
  const errors = [];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('Transaction spec must be a JSON object.');
  }

  const type = String(spec.type || '').toLowerCase();
  if (!['check', 'expense', 'deposit'].includes(type)) {
    errors.push('type is required and must be check, expense, or deposit');
  }
  if (!isValidDate(spec.txn_date)) {
    errors.push('txn_date is required and must be a real date in YYYY-MM-DD format');
  }
  if (spec.bank_account_id === undefined || spec.bank_account_id === null || spec.bank_account_id === '') {
    errors.push('bank_account_id is required');
  }
  if (!Array.isArray(spec.lines) || spec.lines.length === 0) {
    errors.push('lines must contain at least one transaction line');
  } else {
    spec.lines.forEach((line, index) => {
      if (!line || typeof line !== 'object') {
        errors.push(`lines[${index}] must be an object`);
        return;
      }
      if (typeof line.amount !== 'number' || !Number.isFinite(line.amount) || line.amount <= 0) {
        errors.push(`lines[${index}].amount must be a positive number`);
      } else if (!hasAtMostTwoDecimals(line.amount)) {
        errors.push(`lines[${index}].amount must have no more than 2 decimal places`);
      }
      if (line.account_id === undefined || line.account_id === null || line.account_id === '') {
        errors.push(`lines[${index}].account_id is required`);
      }
    });
  }
  if (type === 'deposit' && spec.vendor_id !== undefined) {
    errors.push('vendor_id is only valid for check or expense transactions, not deposits');
  }
  if (type === 'deposit' && spec.doc_number !== undefined) {
    errors.push('doc_number is only valid for check or expense transactions, not deposits');
  }

  if (errors.length) {
    throw new Error(`Invalid transaction spec:\n- ${errors.join('\n- ')}`);
  }
  return spec;
}

function optionalRef(value) {
  return value === undefined || value === null || value === '' ? null : { value: String(value) };
}

function buildTxnPayload(spec, bankAccount = {}) {
  validateSpec(spec);
  const type = spec.type.toLowerCase();
  const accountType = typeof bankAccount === 'string'
    ? bankAccount
    : bankAccount.AccountType || bankAccount.accountType || bankAccount.bank_account_type;

  if (type === 'deposit') {
    return {
      DepositToAccountRef: { value: String(spec.bank_account_id) },
      TxnDate: spec.txn_date,
      ...(spec.private_note ? { PrivateNote: spec.private_note } : {}),
      Line: spec.lines.map(line => {
        const detail = {
          AccountRef: { value: String(line.account_id) },
        };
        const classRef = optionalRef(line.class_id);
        if (classRef) detail.ClassRef = classRef;
        const customerRef = optionalRef(line.customer_id);
        if (customerRef) detail.Entity = { ...customerRef, type: 'CUSTOMER' };
        return {
          Amount: line.amount,
          DetailType: 'DepositLineDetail',
          ...(line.description ? { Description: line.description } : {}),
          DepositLineDetail: detail,
        };
      }),
    };
  }

  const paymentType = type === 'check'
    ? 'Check'
    : accountType === 'Credit Card' ? 'CreditCard' : 'Cash';
  return {
    PaymentType: paymentType,
    AccountRef: { value: String(spec.bank_account_id) },
    TxnDate: spec.txn_date,
    ...(spec.doc_number ? { DocNumber: String(spec.doc_number) } : {}),
    ...(spec.private_note ? { PrivateNote: spec.private_note } : {}),
    ...(spec.vendor_id
      ? { EntityRef: { value: String(spec.vendor_id), type: 'Vendor' } }
      : {}),
    Line: spec.lines.map(line => {
      const detail = {
        AccountRef: { value: String(line.account_id) },
      };
      const classRef = optionalRef(line.class_id);
      if (classRef) detail.ClassRef = classRef;
      const customerRef = optionalRef(line.customer_id);
      if (customerRef) detail.CustomerRef = customerRef;
      return {
        Amount: line.amount,
        DetailType: 'AccountBasedExpenseLineDetail',
        ...(line.description ? { Description: line.description } : {}),
        AccountBasedExpenseLineDetail: detail,
      };
    }),
  };
}

function qboErrorMessage(error) {
  return (
    error?.fault?.error?.[0]?.Message ||
    error?.Fault?.Error?.[0]?.Message ||
    error?.message ||
    'unknown error'
  );
}

async function validateAgainstQBO(spec, qbo, classes) {
  const issues = [];
  let bankAccount = {};

  try {
    bankAccount = await promisify(qbo, 'getAccount', String(spec.bank_account_id));
    spec._resolvedBankAccount = {
      name: bankAccount.Name,
      type: bankAccount.AccountType,
      subtype: bankAccount.AccountSubType,
    };
    if (spec.type === 'expense') {
      if (!['Bank', 'Credit Card'].includes(bankAccount.AccountType)) {
        issues.push(
          `PAYMENT ACCOUNT TYPE [${spec.bank_account_id}]: expected Bank or Credit Card, got ${bankAccount.AccountType}`
        );
      }
    } else if (bankAccount.AccountType !== 'Bank') {
      issues.push(
        `PAYMENT ACCOUNT TYPE [${spec.bank_account_id}]: expected Bank, got ${bankAccount.AccountType}`
      );
    }
  } catch (error) {
    issues.push(`PAYMENT ACCOUNT NOT FOUND [${spec.bank_account_id}]: ${qboErrorMessage(error)}`);
  }

  for (const line of spec.lines) {
    try {
      const account = await promisify(qbo, 'getAccount', String(line.account_id));
      line._resolved = {
        name: account.Name,
        type: account.AccountType,
        subtype: account.AccountSubType,
      };
    } catch (error) {
      issues.push(`ACCOUNT NOT FOUND [${line.account_id}]: ${qboErrorMessage(error)}`);
    }

    if (line.customer_id !== undefined && line.customer_id !== null && line.customer_id !== '') {
      try {
        const customer = await promisify(qbo, 'getCustomer', String(line.customer_id));
        line._resolvedCustomer = {
          name: customer.DisplayName || customer.FullyQualifiedName || customer.Name,
        };
      } catch (error) {
        issues.push(`CUSTOMER NOT FOUND [${line.customer_id}]: ${qboErrorMessage(error)}`);
      }
    }
  }

  if (spec.vendor_id !== undefined && spec.vendor_id !== null && spec.vendor_id !== '') {
    try {
      const vendor = await promisify(qbo, 'getVendor', String(spec.vendor_id));
      spec._resolvedVendor = {
        name: vendor.DisplayName || vendor.FullyQualifiedName || vendor.Name,
      };
    } catch (error) {
      issues.push(`VENDOR NOT FOUND [${spec.vendor_id}]: ${qboErrorMessage(error)}`);
    }
  }

  issues.push(...validateLineClasses(spec.lines, classes));
  return { issues, bankAccount };
}

function fmt(amount) {
  return '$' + Number(amount).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function markdownCell(value) {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function previewMarkdown(spec, payload, clientConfig, clientSlug, draftId, issues) {
  const lines = [];
  const bank = spec._resolvedBankAccount || {};
  const payee = spec.vendor_id
    ? `[${spec.vendor_id}] ${spec._resolvedVendor?.name || '?'}`
    : '—';

  lines.push(`# Draft ${spec.type[0].toUpperCase()}${spec.type.slice(1)} — ${draftId}`);
  lines.push('');
  lines.push(`- **Client:** ${clientConfig.client_display_name || clientSlug}`);
  lines.push(`- **Type:** ${spec.type}`);
  lines.push(`- **Date:** ${spec.txn_date}`);
  lines.push(`- **Payee:** ${payee}`);
  lines.push(
    `- **Bank/payment account:** [${spec.bank_account_id}] ${bank.name || '?'}${bank.type ? ` (${bank.type})` : ''}`
  );
  lines.push(`- **Document number:** ${spec.doc_number || '—'}`);
  lines.push(`- **Memo:** ${spec.private_note || '—'}`);
  lines.push('');
  lines.push('## Lines');
  lines.push('');
  lines.push('| Account | Class | Description | Amount |');
  lines.push('|---|---|---|---:|');
  for (let index = 0; index < spec.lines.length; index++) {
    const line = spec.lines[index];
    const account = line._resolved || {};
    const className = line.class_id
      ? line._resolvedClass?.name || `? [${line.class_id}]`
      : '—';
    lines.push(
      `| [${line.account_id}] ${markdownCell(account.name || '?')} | ${markdownCell(className)} | ` +
      `${markdownCell(payload.Line[index].Description || '—')} | ${fmt(line.amount)} |`
    );
  }
  const total = spec.lines.reduce((sum, line) => sum + line.amount, 0);
  lines.push(`| **Total** |  |  | **${fmt(total)}** |`);
  lines.push('');
  if (issues.length) {
    lines.push('## ⚠️ Validation issues');
    lines.push('');
    for (const issue of issues) lines.push(`- ${issue}`);
    lines.push('');
  } else {
    lines.push('**Validation:** Accounts, payees, customers, and classes resolved against live QBO. ✓');
    lines.push('');
  }
  lines.push('## Status');
  lines.push('');
  lines.push('**DRAFT** — not posted to QBO.');
  lines.push('');
  lines.push(`To post: \`node txn.js post ${clientSlug} ${draftId} --confirm\``);
  return lines.join('\n');
}

function loadOptionalClientConfig(clientSlug) {
  const rulesPath = path.join(__dirname, 'clients', clientSlug, 'je-rules.json');
  if (!fs.existsSync(rulesPath)) {
    return { client: clientSlug, client_display_name: clientSlug };
  }
  return {
    ...JSON.parse(fs.readFileSync(rulesPath, 'utf8')),
    client: clientSlug,
  };
}

function tokenClientFor(clientSlug) {
  const scoped = tokenStore.pathsFor(IS_SANDBOX, clientSlug);
  return fs.existsSync(scoped.tokens) ? clientSlug : null;
}

function assertRealm(config, tokens, clientSlug) {
  if (config.realm_id && String(tokens.realm_id) !== String(config.realm_id)) {
    throw new Error(
      `Connected company (realm ${tokens.realm_id}) is not ${config.client_display_name || clientSlug} ` +
      `(realm ${config.realm_id}). Run: qbo auth --client ${clientSlug}`
    );
  }
}

function nextDraftId(clientSlug, spec) {
  const dir = path.join(__dirname, 'drafts', clientSlug, 'txn');
  fs.mkdirSync(dir, { recursive: true });
  for (let counter = 1; counter <= 999; counter++) {
    const id = `${spec.txn_date}-${spec.type}-${String(counter).padStart(3, '0')}`;
    if (
      !fs.existsSync(path.join(dir, `${id}.json`)) &&
      !fs.existsSync(path.join(dir, `${id}.md`))
    ) {
      return { id, dir };
    }
  }
  throw new Error(`No draft number is available for ${spec.txn_date} ${spec.type}.`);
}

async function draft(clientSlug, specFile) {
  validateClientSlug(clientSlug);
  if (!specFile) throw new Error('A transaction spec JSON file is required.');
  const absoluteSpecPath = path.resolve(specFile);
  if (!fs.existsSync(absoluteSpecPath)) {
    throw new Error(`Spec file not found: ${absoluteSpecPath}`);
  }

  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(absoluteSpecPath, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read transaction spec JSON: ${error.message}`);
  }
  validateSpec(spec);
  spec.type = spec.type.toLowerCase();

  const config = loadOptionalClientConfig(clientSlug);
  const tokenClient = tokenClientFor(clientSlug);
  const tokens = await refreshIfNeeded(tokenClient);
  assertRealm(config, tokens, clientSlug);
  const qbo = getClient(tokens);

  const needsClasses = spec.lines.some(
    line => line.class_id !== undefined && line.class_id !== null && line.class_id !== ''
  );
  const classes = needsClasses ? await fetchClasses(tokens, API_BASE) : [];
  const { issues, bankAccount } = await validateAgainstQBO(spec, qbo, classes);
  const payload = buildTxnPayload(spec, bankAccount);
  const { id: draftId, dir } = nextDraftId(clientSlug, spec);
  const preview = previewMarkdown(spec, payload, config, clientSlug, draftId, issues);
  const previewPath = path.join(dir, `${draftId}.md`);
  const payloadPath = path.join(dir, `${draftId}.json`);
  fs.writeFileSync(previewPath, preview);
  fs.writeFileSync(payloadPath, JSON.stringify(payload, null, 2));

  console.log(`\nDRAFT ${draftId}${issues.length ? `  [${issues.length} issue(s)]` : ''}`);
  console.log(`Preview: ${previewPath}`);
  console.log(`Payload: ${payloadPath}`);
  console.log('NOTHING posted to QBO.\n');
}

function typeFromDraftId(draftId) {
  const match = /^\d{4}-\d{2}-\d{2}-(check|expense|deposit)-\d{3}$/.exec(draftId || '');
  if (!match) {
    throw new Error(
      'Draft ID must look like YYYY-MM-DD-check-001, YYYY-MM-DD-expense-001, or YYYY-MM-DD-deposit-001.'
    );
  }
  return match[1];
}

async function post(clientSlug, draftId) {
  if (!process.argv.includes('--confirm')) {
    console.error('\nRefusing to post without --confirm flag.\n');
    console.error('This will write a real transaction to QBO. Re-run with --confirm to proceed.\n');
    process.exit(1);
  }

  validateClientSlug(clientSlug);
  const type = typeFromDraftId(draftId);
  const payloadPath = path.join(__dirname, 'drafts', clientSlug, 'txn', `${draftId}.json`);
  if (!fs.existsSync(payloadPath)) {
    throw new Error(`No draft found at ${payloadPath}. Run draft first.`);
  }
  const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
  const config = loadOptionalClientConfig(clientSlug);
  const tokenClient = tokenClientFor(clientSlug);
  const tokens = await refreshIfNeeded(tokenClient);
  assertRealm(config, tokens, clientSlug);
  const qbo = getClient(tokens);

  let companyName = config.client_display_name;
  if (!config.realm_id) {
    try {
      const company = await promisify(qbo, 'getCompanyInfo', String(tokens.realm_id));
      companyName = company.CompanyName || companyName;
    } catch (_) {
      companyName = companyName || '(company name unavailable)';
    }
  }
  console.log(`\nPosting ${type} to ${companyName || clientSlug} (realm ${tokens.realm_id}, ${ENV})...`);

  const method = type === 'deposit' ? 'createDeposit' : 'createPurchase';
  const result = await promisify(qbo, method, payload);
  const audit = {
    posted_at: new Date().toISOString(),
    client: clientSlug,
    realm_id: tokens.realm_id,
    environment: ENV,
    type,
    qbo_id: result.Id,
    qbo_doc_number: result.DocNumber,
    payload,
  };
  const auditPath = path.join(
    __dirname,
    'drafts',
    clientSlug,
    'txn',
    `${draftId}.posted.json`
  );
  fs.writeFileSync(auditPath, JSON.stringify(audit, null, 2));

  console.log('\n=== POSTED ===');
  console.log(`QBO ID: ${result.Id}`);
  console.log(`Document number: ${result.DocNumber || '—'}`);
  console.log(`Audit log: ${auditPath}\n`);
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  const args = parsed.args.filter(arg => arg !== '--confirm');
  const command = args[0];

  if (!command || command === 'help') {
    console.log(`
TXN — Expense, check, and deposit draft/post engine

Usage:
  node txn.js draft <client> <spec-file.json>
      Validate against live QBO and write a draft. Nothing is posted.

  node txn.js post <client> <draft-id> --confirm
      Post a previously drafted transaction.

  node txn.js help

Environment: ${ENV} (default: production; pass --sandbox to switch)

Draft outputs:
  drafts/<client>/txn/<draft-id>.md       Human preview
  drafts/<client>/txn/<draft-id>.json     QBO API payload

Post outputs:
  drafts/<client>/txn/<draft-id>.posted.json   Audit log with QBO ID
`);
    return;
  }

  const positionalClient = args[1] || parsed.client;
  if (parsed.client && args[1] && parsed.client !== args[1]) {
    throw new Error(
      `The positional client "${args[1]}" does not match --client "${parsed.client}".`
    );
  }

  switch (command) {
    case 'draft':
      await draft(positionalClient, args[2]);
      break;
    case 'post':
      await post(positionalClient, args[2]);
      break;
    default:
      throw new Error(`Unknown command: ${command}. Run "node txn.js help" for usage.`);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error:', error.message || JSON.stringify(error, null, 2));
    process.exit(1);
  });
}

module.exports = {
  validateSpec,
  validateTxnSpec: validateSpec,
  buildTxnPayload,
  buildTransactionPayload: buildTxnPayload,
  typeFromDraftId,
};
