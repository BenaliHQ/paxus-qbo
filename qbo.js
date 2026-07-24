#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
try {
  require('dotenv').config({ path: path.resolve(__dirname, '.env') });
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}
const tokenStore = require('./tokens');
const { parseCliArgs } = require('./cli-common');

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
    false, // debug
    null,
    '2.0',
    tokens.refresh_token
  );
}

// --- Promisify node-quickbooks callbacks ---

function promisify(qbo, method, ...args) {
  return new Promise((resolve, reject) => {
    qbo[method](...args, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}

// --- Commands ---

async function report(qbo, name, options) {
  const reportMap = {
    'profitandloss': 'reportProfitAndLoss',
    'pnl': 'reportProfitAndLoss',
    'balancesheet': 'reportBalanceSheet',
    'bs': 'reportBalanceSheet',
    'cashflow': 'reportCashFlow',
    'agedreceivables': 'reportAgedReceivables',
    'ar': 'reportAgedReceivables',
    'agedpayables': 'reportAgedPayables',
    'ap': 'reportAgedPayables',
    'trialbalance': 'reportTrialBalance',
    'tb': 'reportTrialBalance',
    'generalledger': 'reportGeneralLedger',
    'gl': 'reportGeneralLedger',
  };

  const method = reportMap[name.toLowerCase()];
  if (!method) {
    console.error(`Unknown report: ${name}`);
    console.error('Available: ProfitAndLoss (pnl), BalanceSheet (bs), CashFlow, AgedReceivables (ar), AgedPayables (ap), TrialBalance (tb), GeneralLedger (gl)');
    process.exit(1);
  }

  const params = {};
  if (options.start) params.start_date = options.start;
  if (options.end) params.end_date = options.end;
  if (options.method) params.accounting_method = options.method;

  const data = await promisify(qbo, method, params);
  console.log(JSON.stringify(data, null, 2));
}

async function accounts(qbo) {
  const data = await promisify(qbo, 'findAccounts', { fetchAll: true });
  const accts = data.QueryResponse.Account || [];
  console.log(`\n${accts.length} accounts found:\n`);
  for (const a of accts) {
    console.log(`  [${a.Id}] ${a.AccountType.padEnd(20)} ${a.Name}${a.CurrentBalance !== undefined ? `  ($${a.CurrentBalance})` : ''}`);
  }
  console.log('');
}

async function transactions(qbo, type, options) {
  const typeMap = {
    'invoice': 'findInvoices',
    'bill': 'findBills',
    'purchase': 'findPurchases',
    'payment': 'findPayments',
    'deposit': 'findDeposits',
    'journalentry': 'findJournalEntries',
    'je': 'findJournalEntries',
    'transfer': 'findTransfers',
    'estimate': 'findEstimates',
    'creditmemo': 'findCreditMemos',
    'vendorcredit': 'findVendorCredits',
  };

  const method = typeMap[(type || 'purchase').toLowerCase()];
  if (!method) {
    console.error(`Unknown transaction type: ${type}`);
    console.error('Available: invoice, bill, purchase, payment, deposit, journalentry (je), transfer, estimate, creditmemo, vendorcredit');
    process.exit(1);
  }

  const params = { fetchAll: true };
  const data = await promisify(qbo, method, params);
  console.log(JSON.stringify(data, null, 2));
}

async function queryData(tokens, sql) {
  const url = `${API_BASE}/v3/company/${tokens.realm_id}/query?query=${encodeURIComponent(sql)}`;
  const res = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${tokens.access_token}`,
      'Accept': 'application/json'
    }
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Query failed (${res.status}): ${text}`);
  }
  return res.json();
}

async function query(tokens, sql) {
  const data = await queryData(tokens, sql);
  console.log(JSON.stringify(data, null, 2));
}

async function customers(qbo) {
  const data = await promisify(qbo, 'findCustomers', { fetchAll: true });
  const custs = data.QueryResponse.Customer || [];
  console.log(`\n${custs.length} customers found:\n`);
  for (const c of custs) {
    console.log(`  [${c.Id}] ${c.DisplayName}${c.Balance ? `  (Balance: $${c.Balance})` : ''}`);
  }
  console.log('');
}

async function vendors(qbo) {
  const data = await promisify(qbo, 'findVendors', { fetchAll: true });
  const vends = data.QueryResponse.Vendor || [];
  console.log(`\n${vends.length} vendors found:\n`);
  for (const v of vends) {
    console.log(`  [${v.Id}] ${v.DisplayName}${v.Balance ? `  (Balance: $${v.Balance})` : ''}`);
  }
  console.log('');
}

async function doctor(client) {
  const checks = [];
  const record = (name, ok, detail) => { checks.push({ name, ok, detail }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); };

  console.log(
    client
      ? `QBO doctor — checking client "${client}" against ${ENV}\n`
      : `QBO doctor — running health checks against ${ENV}\n`
  );

  // 1. Tokens file present
  try {
    const status = tokenStore.authStatus(ENV, client);
    if (!status.ok) { record('Tokens present', false, status.reason); throw new Error('no tokens'); }
    record('Tokens present', true, `realm ${status.realm_id}, ${status.history_entries} history entries`);
  } catch (e) {
    record('Doctor halted', false, e.message);
    process.exit(1);
  }

  // 2. Force refresh round-trip
  try {
    const fs = require('fs');
    const p = tokenStore.pathsFor(IS_SANDBOX, client);
    const t = JSON.parse(fs.readFileSync(p.tokens, 'utf8'));
    t.created_at = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    fs.writeFileSync(p.tokens, JSON.stringify(t, null, 2));
    await tokenStore.ensureFresh({
      env: ENV,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      client,
    });
    record('Refresh round-trip', true, 'token refreshed successfully');
  } catch (e) {
    record('Refresh round-trip', false, e.message);
    process.exit(1);
  }

  // 3. Live API call
  try {
    const tokens = await refreshIfNeeded(client);
    const qbo = getClient(tokens);
    const data = await new Promise((resolve, reject) => {
      qbo.getCompanyInfo(tokens.realm_id, (err, info) => err ? reject(err) : resolve(info));
    });
    record('Live API call', true, `company: ${data.CompanyName || '(no name)'}`);
  } catch (e) {
    record('Live API call', false, e.message);
    process.exit(1);
  }

  console.log('\nAll checks passed. ✓');
}

function listClients() {
  const stateBase = process.env.QBO_STATE_DIR || __dirname;
  const stateClientsDir = path.join(stateBase, 'clients');
  const rulesClientsDir = path.join(__dirname, 'clients');
  const slugs = new Set();

  for (const dir of new Set([stateClientsDir, rulesClientsDir])) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) slugs.add(entry.name);
    }
  }

  console.log('\nQuickBooks client connections:\n');
  const legacyPath = tokenStore.pathsFor(IS_SANDBOX).tokens;
  if (fs.existsSync(legacyPath)) {
    const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    console.log(`  (default — no --client)  connected, realm ${legacy.realm_id || '?'}`);
  } else {
    console.log('  (default — no --client)  not connected');
  }

  for (const slug of [...slugs].sort()) {
    const tokenPath = tokenStore.pathsFor(IS_SANDBOX, slug).tokens;
    const rulesPath = path.join(rulesClientsDir, slug, 'je-rules.json');
    let displayName = '';
    if (fs.existsSync(rulesPath)) {
      try {
        displayName = JSON.parse(fs.readFileSync(rulesPath, 'utf8')).client_display_name || '';
      } catch (_) {
        displayName = '';
      }
    }
    if (fs.existsSync(tokenPath)) {
      const tokens = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      console.log(
        `  ${slug}${displayName ? ` — ${displayName}` : ''}: connected, realm ${tokens.realm_id || '?'}`
      );
    } else {
      console.log(`  ${slug}${displayName ? ` — ${displayName}` : ''}: not connected`);
    }
  }
  console.log('');
}

const ENTITY_TYPES = {
  je: 'JournalEntry',
  journalentry: 'JournalEntry',
  purchase: 'Purchase',
  check: 'Purchase',
  expense: 'Purchase',
  deposit: 'Deposit',
  invoice: 'Invoice',
  bill: 'Bill',
  payment: 'Payment',
  vendorcredit: 'VendorCredit',
  transfer: 'Transfer',
};

const CONTENT_TYPES = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.csv': 'text/csv',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain',
};

function resolveEntityType(value) {
  const entityType = ENTITY_TYPES[String(value || '').toLowerCase()];
  if (!entityType) {
    throw new Error(
      `Unknown entity type "${value || ''}". Use je, purchase, check, expense, deposit, invoice, bill, payment, vendorcredit, or transfer.`
    );
  }
  return entityType;
}

function attachmentFaultMessages(data) {
  const responses = Array.isArray(data?.AttachableResponse)
    ? data.AttachableResponse
    : [data?.AttachableResponse || data];
  const messages = [];
  for (const item of responses) {
    const fault = item?.Fault;
    for (const error of fault?.Error || []) {
      messages.push(error.Message || error.Detail || JSON.stringify(error));
    }
  }
  return messages;
}

async function attach(tokens, entityTypeArg, txnId, filePath, note) {
  const entityType = resolveEntityType(entityTypeArg);
  if (!txnId) throw new Error('A QuickBooks transaction ID is required.');
  if (!filePath) throw new Error('A file path is required.');

  const absolutePath = path.resolve(filePath);
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    throw new Error(`File not found: ${absolutePath}`);
  }
  const size = fs.statSync(absolutePath).size;
  if (size > 90 * 1024 * 1024) {
    throw new Error('File is larger than 90 MB. Choose a smaller file before attaching it.');
  }

  const fileName = path.basename(absolutePath);
  const contentType = CONTENT_TYPES[path.extname(fileName).toLowerCase()] || 'application/octet-stream';
  const metadata = {
    AttachableRef: [{ EntityRef: { type: entityType, value: String(txnId) } }],
    FileName: fileName,
    ContentType: contentType,
  };
  if (note) metadata.Note = note;

  const form = new FormData();
  form.append(
    'file_metadata_01',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' })
  );
  form.append(
    'file_content_01',
    new Blob([fs.readFileSync(absolutePath)], { type: contentType }),
    fileName
  );

  const url = `${API_BASE}/v3/company/${tokens.realm_id}/upload`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: 'application/json',
    },
    body: form,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error(`Attachment upload failed (${res.status}): ${text}`);
  }

  const faultMessages = attachmentFaultMessages(data);
  if (!res.ok || faultMessages.length) {
    throw new Error(
      faultMessages.length
        ? `Attachment upload failed:\n${faultMessages.map(message => `- ${message}`).join('\n')}`
        : `Attachment upload failed (${res.status}).`
    );
  }

  const responses = Array.isArray(data.AttachableResponse)
    ? data.AttachableResponse
    : [data.AttachableResponse];
  const attachable = responses.find(item => item?.Attachable)?.Attachable;
  if (!attachable) throw new Error('QuickBooks accepted the upload but returned no attachment record.');

  console.log(
    `Attached [${attachable.Id}] ${attachable.FileName || fileName} to ${entityType} ${txnId}.`
  );
}

function formatAttachmentSize(size) {
  if (size === null || size === undefined || size === '') return 'size unknown';
  const bytes = Number(size);
  if (!Number.isFinite(bytes)) return String(size);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function attachments(tokens, entityTypeArg, txnId) {
  const entityType = resolveEntityType(entityTypeArg);
  if (!txnId) throw new Error('A QuickBooks transaction ID is required.');

  const data = await queryData(tokens, 'SELECT * FROM attachable MAXRESULTS 1000');
  const all = data.QueryResponse?.Attachable || [];
  const matching = all.filter(attachable =>
    (attachable.AttachableRef || []).some(ref =>
      String(ref.EntityRef?.type).toLowerCase() === entityType.toLowerCase() &&
      String(ref.EntityRef?.value) === String(txnId)
    )
  );

  console.log(`\nAttachments for ${entityType} ${txnId}:\n`);
  for (const item of matching) {
    console.log(
      `  [${item.Id}] ${item.FileName || '(unnamed)'} (${formatAttachmentSize(item.Size)}) — ${item.Note || '—'}`
    );
  }
  console.log(`\n${matching.length} attachment(s).\n`);
}

// --- CLI ---

async function main() {
  const { client, args } = parseCliArgs(process.argv.slice(2));
  const command = args[0];

  if (!command || command === 'help') {
    console.log(`
QBO CLI — QuickBooks Online from the command line

Usage: node qbo.js <command> [options]

Commands:
  clients              List saved client connections and their realms

  report <name>        Pull a financial report
                       Names: ProfitAndLoss/pnl, BalanceSheet/bs, CashFlow,
                              AgedReceivables/ar, AgedPayables/ap,
                              TrialBalance/tb, GeneralLedger/gl
                       Options: --start YYYY-MM-DD  --end YYYY-MM-DD  --method Accrual|Cash

  accounts             List chart of accounts with balances

  transactions <type>  List transactions by type
                       Types: invoice, bill, purchase, payment, deposit,
                              journalentry/je, transfer, estimate, creditmemo, vendorcredit

  customers            List all customers

  vendors              List all vendors

  query "<SQL>"        Run a raw QBO query
                       Example: node qbo.js query "SELECT * FROM Invoice WHERE Balance > '0'"

  attach <type> <id> <file> [--note "text"]
                       Attach a document to a QBO transaction

  attachments <type> <id>
                       List documents attached to a QBO transaction

  auth-status          Show token age and refresh-token expiry estimate

  doctor               Run health checks: tokens present, refresh round-trip, live API call

Global options:
  --client <slug>      Use that client's saved QuickBooks connection
  --sandbox            Use the QuickBooks sandbox

Examples:
  node qbo.js report pnl --start 2024-01-01 --end 2024-12-31
  node qbo.js report bs
  node qbo.js accounts
  node qbo.js transactions invoice
  node qbo.js customers
  node qbo.js query "SELECT * FROM Account WHERE AccountType = 'Expense'"
  node qbo.js report pnl --client acme
  node qbo.js attach purchase 145 owner-statement.pdf --note "July owner statement"
`);
    return;
  }

  if (command === 'clients') {
    listClients();
    return;
  }

  if (command === 'auth-status') {
    console.log(JSON.stringify(tokenStore.authStatus(ENV, client), null, 2));
    return;
  }

  if (command === 'doctor') {
    await doctor(client);
    return;
  }

  const tokens = await refreshIfNeeded(client);
  const qboCommands = new Set([
    'report',
    'accounts',
    'transactions',
    'customers',
    'vendors',
  ]);
  const qbo = qboCommands.has(command) ? getClient(tokens) : null;

  // Parse --key value flags
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--') && args[i + 1]) {
      options[args[i].slice(2)] = args[i + 1];
      i++;
    }
  }

  switch (command) {
    case 'report':
      await report(qbo, args[1], options);
      break;
    case 'accounts':
      await accounts(qbo);
      break;
    case 'transactions':
      await transactions(qbo, args[1], options);
      break;
    case 'customers':
      await customers(qbo);
      break;
    case 'vendors':
      await vendors(qbo);
      break;
    case 'query':
      await query(tokens, args[1]);
      break;
    case 'attach':
      await attach(tokens, args[1], args[2], args[3], options.note);
      break;
    case 'attachments':
      await attachments(tokens, args[1], args[2]);
      break;
    default:
      console.error(`Unknown command: ${command}. Run "node qbo.js help" for usage.`);
      process.exit(1);
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Error:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  queryData,
  resolveEntityType,
  formatAttachmentSize,
};
