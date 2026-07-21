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
const API_BASE = IS_SANDBOX
  ? 'https://sandbox-quickbooks.api.intuit.com'
  : 'https://quickbooks.api.intuit.com';

async function refreshIfNeeded() {
  return tokenStore.ensureFresh({ env: ENV, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
}

function getClient(tokens) {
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

async function query(tokens, sql) {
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
  const data = await res.json();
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

async function doctor() {
  const checks = [];
  const record = (name, ok, detail) => { checks.push({ name, ok, detail }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); };

  console.log('QBO doctor — running health checks against ' + ENV + '\n');

  // 1. Tokens file present
  try {
    const status = tokenStore.authStatus(ENV);
    if (!status.ok) { record('Tokens present', false, status.reason); throw new Error('no tokens'); }
    record('Tokens present', true, `realm ${status.realm_id}, ${status.history_entries} history entries`);
  } catch (e) {
    record('Doctor halted', false, e.message);
    process.exit(1);
  }

  // 2. Force refresh round-trip
  try {
    const fs = require('fs');
    const p = tokenStore.pathsFor(IS_SANDBOX);
    const t = JSON.parse(fs.readFileSync(p.tokens, 'utf8'));
    const original = { ...t };
    t.created_at = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    fs.writeFileSync(p.tokens, JSON.stringify(t, null, 2));
    const fresh = await tokenStore.ensureFresh({ env: ENV, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    record('Refresh round-trip', true, `new access token tail …${fresh.access_token.slice(-8)}`);
  } catch (e) {
    record('Refresh round-trip', false, e.message);
    process.exit(1);
  }

  // 3. Live API call
  try {
    const tokens = await refreshIfNeeded();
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

// --- CLI ---

async function main() {
  const args = process.argv.slice(2).filter(a => a !== '--sandbox' && a !== '--production');
  const command = args[0];

  if (!command || command === 'help') {
    console.log(`
QBO CLI — QuickBooks Online from the command line

Usage: node qbo.js <command> [options]

Commands:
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

  auth-status          Show token age and refresh-token expiry estimate

  doctor               Run health checks: tokens present, refresh round-trip, live API call

Examples:
  node qbo.js report pnl --start 2024-01-01 --end 2024-12-31
  node qbo.js report bs
  node qbo.js accounts
  node qbo.js transactions invoice
  node qbo.js customers
  node qbo.js query "SELECT * FROM Account WHERE AccountType = 'Expense'"
`);
    return;
  }

  if (command === 'auth-status') {
    console.log(JSON.stringify(tokenStore.authStatus(ENV), null, 2));
    return;
  }

  if (command === 'doctor') {
    await doctor();
    return;
  }

  const tokens = await refreshIfNeeded();
  const qbo = getClient(tokens);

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
    default:
      console.error(`Unknown command: ${command}. Run "node qbo.js help" for usage.`);
      process.exit(1);
  }
}

main().catch(err => {
  console.error('Error:', err.message || err);
  process.exit(1);
});
