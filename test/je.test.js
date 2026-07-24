const test = require('node:test');
const assert = require('node:assert/strict');

const { buildJEPayload } = require('../je');

function rule(overrides = {}) {
  return {
    id: 'monthly-entry',
    name: 'Monthly entry',
    lines: [
      { posting: 'Debit', amount: 100, account_id: '10' },
      { posting: 'Credit', amount: 100, account_id: '20' },
    ],
    ...overrides,
  };
}

test('buildJEPayload adds ClassRef only when class_id is present', () => {
  const input = rule({
    lines: [
      { posting: 'Debit', amount: 100, account_id: '10', class_id: 5001 },
      { posting: 'Credit', amount: 100, account_id: '20' },
    ],
  });
  const payload = buildJEPayload(input, '2026-04', {});

  assert.deepEqual(
    payload.Line[0].JournalEntryLineDetail.ClassRef,
    { value: '5001' }
  );
  assert.equal(
    Object.hasOwn(payload.Line[1].JournalEntryLineDetail, 'ClassRef'),
    false
  );
});

test('buildJEPayload uses line description then falls back to rule name', () => {
  const input = rule({
    lines: [
      {
        posting: 'Debit',
        amount: 100,
        account_id: '10',
        description: 'Property management fee',
      },
      { posting: 'Credit', amount: 100, account_id: '20' },
    ],
  });
  const payload = buildJEPayload(input, '2026-04', {});

  assert.equal(payload.Line[0].Description, 'Property management fee');
  assert.equal(payload.Line[1].Description, 'Monthly entry');
});

test('transaction date precedence is override then rule day then period end', () => {
  assert.equal(
    buildJEPayload(rule({ txn_date_day: 12 }), '2026-04', {}, '2026-04-07').TxnDate,
    '2026-04-07'
  );
  assert.equal(
    buildJEPayload(rule({ txn_date_day: 12 }), '2026-04', {}).TxnDate,
    '2026-04-12'
  );
  assert.equal(
    buildJEPayload(rule(), '2026-04', {}).TxnDate,
    '2026-04-30'
  );
});

test('txn_date_day clamps to 30-day months and February', () => {
  assert.equal(
    buildJEPayload(rule({ txn_date_day: 31 }), '2026-04', {}).TxnDate,
    '2026-04-30'
  );
  assert.equal(
    buildJEPayload(rule({ txn_date_day: 31 }), '2026-02', {}).TxnDate,
    '2026-02-28'
  );
  assert.equal(
    buildJEPayload(rule({ txn_date_day: 31 }), '2028-02', {}).TxnDate,
    '2028-02-29'
  );
});
