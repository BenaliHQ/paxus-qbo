const fs = require('fs');
const path = require('path');
const https = require('https');
const { URLSearchParams } = require('url');

const LOCK_TIMEOUT_MS = 30000;
const STALE_LOCK_MS = 60000;
const HISTORY_LIMIT = 10;
const { validateClientSlug } = require('./cli-common');

function pathsFor(isSandbox, clientSlug) {
  const suffix = isSandbox ? '-sandbox' : '';
  // QBO_STATE_DIR lets the operator point token state at a RAM disk so nothing
  // touches the SSD. Falls back to the repo dir if unset.
  let baseDir = process.env.QBO_STATE_DIR || __dirname;
  if (clientSlug !== null && clientSlug !== undefined) {
    validateClientSlug(clientSlug);
    baseDir = path.join(baseDir, 'clients', clientSlug);
  }
  if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  return {
    tokens: path.join(baseDir, `tokens${suffix}.json`),
    lock: path.join(baseDir, `tokens${suffix}.lock`),
    history: path.join(baseDir, `tokens${suffix}.history.jsonl`),
  };
}

function load(p, client) {
  if (!fs.existsSync(p.tokens)) {
    if (client) {
      throw new Error(`No connection for client "${client}". Run: qbo auth --client ${client}`);
    }
    throw new Error(`No ${path.basename(p.tokens)} found. Re-auth: node auth-poc.js url`);
  }
  return JSON.parse(fs.readFileSync(p.tokens, 'utf8'));
}

function saveAtomic(p, tokens) {
  const tmp = p.tokens + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p.tokens);
  try { fs.chmodSync(p.tokens, 0o600); } catch (_) {}
}

function appendHistory(p, tokens) {
  const entry = JSON.stringify({
    refreshed_at: new Date().toISOString(),
    refresh_token: tokens.refresh_token,
    expires_in: tokens.expires_in,
  }) + '\n';
  fs.appendFileSync(p.history, entry);
  try {
    const lines = fs.readFileSync(p.history, 'utf8').trim().split('\n');
    if (lines.length > HISTORY_LIMIT) {
      fs.writeFileSync(p.history, lines.slice(-HISTORY_LIMIT).join('\n') + '\n');
    }
  } catch (_) {}
}

async function withLock(lockPath, fn) {
  const start = Date.now();
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      try {
        return await fn();
      } finally {
        try { fs.unlinkSync(lockPath); } catch (_) {}
      }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (_) {}
      if (Date.now() - start > LOCK_TIMEOUT_MS) {
        throw new Error('Timed out waiting for token lock');
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }
}

function postForm(host, pathname, headers, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      method: 'POST', host, path: pathname,
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('Bad JSON: ' + data)); }
        } else {
          const err = new Error(`HTTP ${res.statusCode}: ${data}`);
          err.statusCode = res.statusCode;
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function withRetry(fn, { tries = 3, baseDelayMs = 500 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try { return await fn(); }
    catch (e) {
      lastErr = e;
      const transient = !e.statusCode || e.statusCode >= 500 || ['ECONNRESET','ETIMEDOUT','ENOTFOUND','EAI_AGAIN'].includes(e.code);
      if (!transient || attempt === tries) throw e;
      await new Promise(r => setTimeout(r, baseDelayMs * Math.pow(2, attempt - 1)));
    }
  }
  throw lastErr;
}

const INTUIT_OAUTH = { host: 'oauth.platform.intuit.com', path: '/oauth2/v1/tokens/bearer' };

async function exchangeAuthCode({ env, clientId, clientSecret, code, redirectUri, realmId }) {
  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  }).toString();
  const r = await withRetry(() => postForm(
    INTUIT_OAUTH.host, INTUIT_OAUTH.path,
    {
      Authorization: `Basic ${auth}`,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body
  ));
  return {
    access_token: r.access_token,
    refresh_token: r.refresh_token,
    realm_id: realmId,
    token_type: 'bearer',
    expires_in: r.expires_in,
    created_at: new Date().toISOString(),
  };
}

async function doRefresh(tokens, env, clientId, clientSecret) {
  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
  }).toString();
  const r = await withRetry(() => postForm(
    INTUIT_OAUTH.host, INTUIT_OAUTH.path,
    {
      Authorization: `Basic ${auth}`,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body
  ));
  return {
    access_token: r.access_token,
    refresh_token: r.refresh_token,
    realm_id: tokens.realm_id,
    token_type: 'bearer',
    expires_in: r.expires_in,
    created_at: new Date().toISOString(),
  };
}

async function ensureFresh({ env, clientId, clientSecret, client }) {
  const p = pathsFor(env === 'sandbox', client);

  return withLock(p.lock, async () => {
    const tokens = load(p, client);
    const created = new Date(tokens.created_at).getTime();
    const expiresAt = created + tokens.expires_in * 1000;

    if (Date.now() < expiresAt - 5 * 60 * 1000) return tokens;

    try {
      const updated = await doRefresh(tokens, env, clientId, clientSecret);
      saveAtomic(p, updated);
      appendHistory(p, updated);
      return updated;
    } catch (err) {
      if (fs.existsSync(p.history)) {
        const lines = fs.readFileSync(p.history, 'utf8').trim().split('\n').reverse();
        for (const line of lines) {
          let past;
          try { past = JSON.parse(line); } catch (_) { continue; }
          if (!past.refresh_token || past.refresh_token === tokens.refresh_token) continue;
          try {
            const trial = { ...tokens, refresh_token: past.refresh_token };
            const updated = await doRefresh(trial, env, clientId, clientSecret);
            saveAtomic(p, updated);
            appendHistory(p, updated);
            console.error('[tokens] Recovered via history fallback.');
            return updated;
          } catch (_) {}
        }
      }
      throw new Error(
        'Token refresh failed and no history fallback worked.\n' +
        (client
          ? `Re-auth: qbo auth --client ${client}\n`
          : 'Re-auth: cd ' + __dirname + ' && node auth-poc.js url\n') +
        'Original error: ' + (err.message || err)
      );
    }
  });
}

function authStatus(env, client) {
  const p = pathsFor(env === 'sandbox', client);
  if (!fs.existsSync(p.tokens)) {
    if (client) {
      return {
        ok: false,
        client,
        reason: `No connection for client "${client}". Run: qbo auth --client ${client}`,
      };
    }
    return { ok: false, reason: 'no tokens.json — run: node auth-poc.js url' };
  }
  const t = JSON.parse(fs.readFileSync(p.tokens, 'utf8'));
  const created = new Date(t.created_at).getTime();
  const accessExpiresAt = created + t.expires_in * 1000;
  const refreshExpiresAt = created + 100 * 24 * 3600 * 1000;
  const historyEntries = fs.existsSync(p.history)
    ? fs.readFileSync(p.history, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
  return {
    ok: true,
    ...(client ? { client } : {}),
    env,
    realm_id: t.realm_id,
    created_at: t.created_at,
    access_token_minutes_left: Math.round((accessExpiresAt - Date.now()) / 60000),
    refresh_token_days_left_approx: Math.round((refreshExpiresAt - Date.now()) / 86400000),
    history_entries: historyEntries,
  };
}

function recordInitialAuth(env, tokens, client) {
  const p = pathsFor(env === 'sandbox', client);
  saveAtomic(p, tokens);
  appendHistory(p, tokens);
}

module.exports = { ensureFresh, authStatus, recordInitialAuth, pathsFor, exchangeAuthCode };
