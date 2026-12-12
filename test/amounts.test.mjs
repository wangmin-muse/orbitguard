import test from 'node:test';
import assert from 'node:assert/strict';
import { purposeHash, stroopsToXlm, xlmToStroops } from '../src/stellar.mjs';

test('XLM amounts convert without floating point', () => {
  assert.equal(xlmToStroops('1.25'), 12_500_000n);
  assert.equal(xlmToStroops('0.0000001'), 1n);
  assert.equal(stroopsToXlm(12_500_000n), '1.25');
  assert.equal(stroopsToXlm(100_000_000n), '10');
  assert.throws(() => xlmToStroops('1.00000001'));
});

test('purpose hashes are deterministic SHA-256 digests', () => {
  assert.equal(purposeHash('invoice-42').length, 32);
  assert.deepEqual(purposeHash('invoice-42'), purposeHash('invoice-42'));
  assert.notDeepEqual(purposeHash('invoice-42'), purposeHash('invoice-43'));
});
