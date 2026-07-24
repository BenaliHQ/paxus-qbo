require('dotenv').config({ path: require('path').resolve(__dirname, '.env') });

const { URL, URLSearchParams } = require('url');
const tokenStore = require('./tokens');
const { parseCliArgs } = require('./cli-common');

const REDIRECT_URI = process.env.QBO_REDIRECT_URI;
let parsedArgs;
try {
  parsedArgs = parseCliArgs(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const { client, args } = parsedArgs;
const ENV = parsedArgs.sandbox ? 'sandbox' : 'production';
const CLIENT_ID = parsedArgs.sandbox ? process.env.QBO_SANDBOX_CLIENT_ID : process.env.QBO_CLIENT_ID;
const CLIENT_SECRET = parsedArgs.sandbox
  ? process.env.QBO_SANDBOX_CLIENT_SECRET
  : process.env.QBO_CLIENT_SECRET;

if (!CLIENT_ID || !CLIENT_SECRET || !REDIRECT_URI) {
  console.error('Missing required env vars. Set QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_REDIRECT_URI in .env');
  process.exit(1);
}
const SCOPE = 'com.intuit.quickbooks.accounting';
const STATE = 'qbo-poc';

const mode = args[0];

if (mode === 'url') {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    scope: SCOPE,
    redirect_uri: REDIRECT_URI,
    state: STATE,
  });
  const authUri = `https://appcenter.intuit.com/connect/oauth2?${params}`;
  console.log('\nOpen this URL in your browser, authorize, then paste the redirected URL back:\n');
  console.log(authUri);
  console.log('');
} else if (mode === 'exchange') {
  const callbackUrl = args[1];
  if (!callbackUrl) {
    console.error('Usage: node auth-poc.js exchange "<full callback URL with ?code=...>"');
    process.exit(1);
  }

  let parsed;
  try { parsed = new URL(callbackUrl); }
  catch (_) { console.error('Invalid URL.'); process.exit(1); }

  const code = parsed.searchParams.get('code');
  const realmId = parsed.searchParams.get('realmId');
  if (!code || !realmId) {
    console.error('Callback URL missing ?code= or ?realmId=');
    process.exit(1);
  }

  tokenStore.exchangeAuthCode({
    env: ENV, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET,
    code, redirectUri: REDIRECT_URI, realmId,
  })
    .then(tokenData => {
      tokenStore.recordInitialAuth(ENV, tokenData, client);
      const tokenPath = tokenStore.pathsFor(parsedArgs.sandbox, client).tokens;
      console.log('\n=== SUCCESS ===');
      console.log(`Realm ID: ${realmId}`);
      console.log(`Saved to: ${tokenPath}\n`);
    })
    .catch(err => {
      console.error('Exchange failed:', err.message || err);
      process.exit(1);
    });
} else {
  console.error('Usage:\n  node auth-poc.js url\n  node auth-poc.js exchange "<callback URL>"');
  process.exit(1);
}
