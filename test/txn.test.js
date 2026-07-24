const test = require('node:test');
const assert = require('node:assert/strict');

const { buildTxnPayload, validateSpec } = require('../txn');

function spec(overrides = {}) {
  return {
    type: 'check',
    txn_date: '2026-07-24',
    bank_account_id: '35',
    vendor_id: '42',
    doc_number: '1057',
    private_note: 'July owner statement',
    lines: [
      {
        amount: 1250,
        account_id: '54',
        class_id: '5001',
        customer_id: '88',
        description: 'Management fee',
      },
    ],
    ...overrides,
  };
}

test('check payload maps to a Check Purchase', () => {
  const payload = buildTxnPayload(spec(), { AccountType: 'Bank' });
  assert.equal(payload.PaymentType, 'Check');
  assert.deepEqual(payload.AccountRef, { value: '35' });
  assert.deepEqual(payload.EntityRef, { value: '42', type: 'Vendor' });
  assert.equal(payload.Line[0].DetailType, 'AccountBasedExpenseLineDetail');
});

test('expense paid from a credit card uses CreditCard payment type', () => {
  const payload = buildTxnPayload(
    spec({ type: 'expense', vendor_id: undefined, doc_number: undefined }),
    { AccountType: 'Credit Card' }
  );
  assert.equal(payload.PaymentType, 'CreditCard');
});

test('deposit payload uses DepositToAccountRef and DepositLineDetail', () => {
  const payload = buildTxnPayload(
    spec({
      type: 'deposit',
      vendor_id: undefined,
      doc_number: undefined,
    }),
    { AccountType: 'Bank' }
  );
  assert.deepEqual(payload.DepositToAccountRef, { value: '35' });
  assert.equal(payload.PaymentType, undefined);
  assert.equal(payload.Line[0].DetailType, 'DepositLineDetail');
  assert.deepEqual(payload.Line[0].DepositLineDetail.Entity, {
    value: '88',
    type: 'CUSTOMER',
  });
});

test('deposit rejects vendor_id and doc_number', () => {
  assert.throws(
    () => validateSpec(spec({ type: 'deposit' })),
    /vendor_id is only valid.*doc_number is only valid/s
  );
});

test('missing required fields are rejected', () => {
  assert.throws(
    () => validateSpec({}),
    /type is required.*txn_date is required.*bank_account_id is required.*lines must contain/s
  );
});

test('negative and three-decimal line amounts are rejected', () => {
  assert.throws(
    () => validateSpec(spec({ lines: [{ amount: -1, account_id: '54' }] })),
    /positive number/
  );
  assert.throws(
    () => validateSpec(spec({ lines: [{ amount: 1.001, account_id: '54' }] })),
    /no more than 2 decimal places/
  );
});
