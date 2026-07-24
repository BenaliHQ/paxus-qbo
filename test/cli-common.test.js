const test = require('node:test');
const assert = require('node:assert/strict');

const { parseCliArgs, extractClientArgs } = require('../cli-common');

test('--client value is extracted and stripped from args', () => {
  assert.deepEqual(
    parseCliArgs(['report', 'pnl', '--client', 'acme', '--start', '2026-01-01']),
    {
      client: 'acme',
      sandbox: false,
      args: ['report', 'pnl', '--start', '2026-01-01'],
    }
  );
});

test('absent --client returns null', () => {
  assert.equal(parseCliArgs(['accounts']).client, null);
});

test('extractClientArgs returns the documented client and args shape', () => {
  assert.deepEqual(
    extractClientArgs(['accounts', '--sandbox', '--client', 'acme']),
    { client: 'acme', args: ['accounts'] }
  );
});
