const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { pathsFor } = require('../tokens');

test('pathsFor scopes a client under clients/<slug>', () => {
  const previous = process.env.QBO_STATE_DIR;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paxus-qbo-tokens-'));
  process.env.QBO_STATE_DIR = stateDir;
  try {
    const paths = pathsFor(false, 'acme-co');
    assert.equal(paths.tokens, path.join(stateDir, 'clients', 'acme-co', 'tokens.json'));
    assert.equal(paths.lock, path.join(stateDir, 'clients', 'acme-co', 'tokens.lock'));
    assert.equal(
      paths.history,
      path.join(stateDir, 'clients', 'acme-co', 'tokens.history.jsonl')
    );
    assert.equal(fs.statSync(path.dirname(paths.tokens)).mode & 0o777, 0o700);
  } finally {
    if (previous === undefined) delete process.env.QBO_STATE_DIR;
    else process.env.QBO_STATE_DIR = previous;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('pathsFor rejects unsafe client slugs', () => {
  assert.throws(() => pathsFor(false, '../outside'), /Invalid client slug/);
  assert.throws(() => pathsFor(false, 'two words'), /Invalid client slug/);
});

test('pathsFor without a client keeps legacy root paths', () => {
  const previous = process.env.QBO_STATE_DIR;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paxus-qbo-legacy-'));
  process.env.QBO_STATE_DIR = stateDir;
  try {
    const paths = pathsFor(true);
    assert.equal(paths.tokens, path.join(stateDir, 'tokens-sandbox.json'));
    assert.equal(paths.lock, path.join(stateDir, 'tokens-sandbox.lock'));
    assert.equal(paths.history, path.join(stateDir, 'tokens-sandbox.history.jsonl'));
  } finally {
    if (previous === undefined) delete process.env.QBO_STATE_DIR;
    else process.env.QBO_STATE_DIR = previous;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
