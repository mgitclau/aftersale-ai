'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { normId, fmtId, fmtIdInput, isValidId, isValidPassword } = require('../src/shared/ids');

test('normId strips spaces and dashes of numeric IDs only', () => {
  assert.strictEqual(normId(' 857 392 614 '), '857392614');
  assert.strictEqual(normId('857-392-614'), '857392614');
  assert.strictEqual(normId('my-pc_01'), 'my-pc_01');
  assert.strictEqual(normId(null), '');
});

test('fmtId groups digits by 3 from the right', () => {
  assert.strictEqual(fmtId('857392614'), '857 392 614');
  assert.strictEqual(fmtId('1302557482'), '1 302 557 482');
  assert.strictEqual(fmtId('12'), '12');
  assert.strictEqual(fmtId('Shop_PC01'), 'Shop_PC01');
});

test('fmtIdInput formats while typing', () => {
  assert.strictEqual(fmtIdInput('8573926'), '8 573 926');
  assert.strictEqual(fmtIdInput('857 39'), '85 739');
  assert.strictEqual(fmtIdInput('abc 12'), 'abc12');
  assert.strictEqual(fmtIdInput('a#b'), 'ab');
});

test('isValidId: 9+ digits or 6–16 char custom ID starting with a letter', () => {
  for (const ok of ['857392614', '857 392 614', '1302557482', '1234567890123456', 'ShopPC', 'my-pc_01', 'A23456789012345B']) assert.ok(isValidId(ok), ok);
  for (const bad of ['', '12345678', '12345678901234567', 'abc', '1abcdef', 'abc de!', 'A234567890123456X', '_abcdef']) assert.ok(!isValidId(bad), bad);
});

test('isValidPassword: exactly 8 digits', () => {
  assert.ok(isValidPassword('12345678'));
  assert.ok(isValidPassword('1234 5678'));
  for (const bad of ['1234567', '123456789', 'abcdefgh', '', null]) assert.ok(!isValidPassword(bad), String(bad));
});
